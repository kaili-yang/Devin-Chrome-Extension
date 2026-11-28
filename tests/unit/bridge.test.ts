import { mkdtempSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { BridgeClient, NOT_CONNECTED_MESSAGE, discoverSockets } from '../../src/host/bridgeClient.js';
import { encodeFrame, onFrames } from '../../src/host/framing.js';
import { cleanStaleSockets, startNativeHost, type NativeHost } from '../../src/host/nativeHost.js';
import { MAX_HOST_TO_EXTENSION_BYTES, PROTOCOL_VERSION, chunkCollector, type ExtensionToHost, type HostToExtension } from '../../src/shared/protocol.js';

/** Plays the extension's side of native messaging on in-memory streams. */
function fakeExtension() {
  const toHost = new PassThrough();
  const fromHost = new PassThrough();
  const received: HostToExtension[] = [];
  let onCall: (m: Extract<HostToExtension, { type: 'call' }>) => void = (m) =>
    send({ type: 'result', id: m.id, result: { content: [{ type: 'text', text: `${m.sessionId}:${m.tool}:${JSON.stringify(m.args)}` }] } });
  const send = (m: ExtensionToHost) => toHost.write(encodeFrame(m));
  let anyHandler: (m: HostToExtension) => void = () => {};
  onFrames(fromHost, (raw) => {
    const m = raw as HostToExtension;
    received.push(m);
    anyHandler(m);
    if (m.type === 'call') onCall(m);
  });
  return {
    input: toHost,
    output: fromHost,
    received,
    send,
    setOnCall: (fn: typeof onCall) => (onCall = fn),
    onAny: (fn: (m: HostToExtension) => void) => (anyHandler = fn),
  };
}

const waitFor = async (pred: () => boolean, ms = 2000) => {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > ms) throw new Error('timeout');
    await new Promise((r) => setTimeout(r, 10));
  }
};

describe('native host ⇄ bridge client', () => {
  let host: NativeHost | null = null;
  const clients: BridgeClient[] = [];
  afterEach(async () => {
    clients.splice(0).forEach((c) => c.close());
    await host?.close();
    host = null;
  });

  const setup = async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dc-'));
    const ext = fakeExtension();
    host = await startNativeHost({ input: ext.input, output: ext.output, runDir: dir, pid: process.pid });
    ext.send({ type: 'hello', protocol: PROTOCOL_VERSION, extension: { version: '0.1.0', browser: 'Test', deviceId: 'dev-1', name: 'Test one' } });
    const client = (sessionId: string) => {
      const c = new BridgeClient({ runDir: dir, sessionId, client: 'test', timeoutMs: 1000 });
      clients.push(c);
      return c;
    };
    return { dir, ext, client };
  };

  it('discovers the socket, routes calls per session and announces sessions', async () => {
    const { dir, ext, client } = await setup();
    expect(discoverSockets(dir)).toEqual([host!.socketPath]);
    const a = client('A');
    const b = client('B');
    const [ra, rb] = await Promise.all([a.call('navigate', { url: 'a.com' }), b.call('find', { query: 'x' })]);
    expect(ra.content[0]).toEqual({ type: 'text', text: 'A:navigate:{"url":"a.com"}' });
    expect(rb.content[0]).toEqual({ type: 'text', text: 'B:find:{"query":"x"}' });
    expect(ext.received.filter((m) => m.type === 'session_opened').map((m) => (m as { sessionId: string }).sessionId).sort()).toEqual(['A', 'B']);
    // Host-side ids are unique even though both clients used id 1.
    const ids = ext.received.filter((m) => m.type === 'call').map((m) => (m as { id: number }).id);
    expect(new Set(ids).size).toBe(ids.length);

    const status = await a.status();
    expect(status).toMatchObject({ connected: true, extension: { browser: 'Test' }, sessions: 2 });

    a.close();
    await waitFor(() => ext.received.some((m) => m.type === 'session_closed' && m.sessionId === 'A'));
  });

  it('prefers a host whose extension said hello over a newer silent one', async () => {
    const { dir, client } = await setup();
    const silent = fakeExtension();
    await new Promise((r) => setTimeout(r, 20));
    const other = await startNativeHost({ input: silent.input, output: silent.output, runDir: dir, pid: 1 });
    try {
      expect(discoverSockets(dir)[0]).toBe(other.socketPath);
      const r = await client('S').call('find', { query: 'x' });
      expect(r.content[0]).toMatchObject({ text: 'S:find:{"query":"x"}' });
      expect(silent.received.some((m) => m.type === 'call')).toBe(false);
    } finally {
      await other.close();
    }
  });

  it('matches out-of-order results to the right caller', async () => {
    const { ext, client } = await setup();
    const held: Array<Extract<HostToExtension, { type: 'call' }>> = [];
    ext.setOnCall((m) => held.push(m));
    const c = client('S');
    const p1 = c.call('t1', {});
    const p2 = c.call('t2', {});
    await waitFor(() => held.length === 2);
    for (const m of [held[1]!, held[0]!]) ext.send({ type: 'result', id: m.id, result: { content: [{ type: 'text', text: m.tool }] } });
    expect((await p1).content[0]).toMatchObject({ text: 't1' });
    expect((await p2).content[0]).toMatchObject({ text: 't2' });
  });

  it('explains a protocol version mismatch instead of forwarding the call', async () => {
    const { ext, client } = await setup();
    ext.send({ type: 'hello', protocol: 99, extension: { version: '9.0.0', browser: 'Test', deviceId: 'dev-1', name: 'Test one' } });
    await new Promise((r) => setTimeout(r, 20));
    const r = await client('S').call('find', { query: 'x' });
    expect(r).toMatchObject({ isError: true, content: [{ text: expect.stringMatching(/Version mismatch: the extension/) }] });
    expect(ext.received.some((m) => m.type === 'call')).toBe(false);
  });

  it('sends calls over 1 MB in pieces that each fit, and refuses absurdly large ones', async () => {
    const { ext, client } = await setup();
    const collect = chunkCollector();
    const sizes: number[] = [];
    let rebuilt: HostToExtension | null = null;
    ext.onAny((m) => {
      if (m.type !== 'chunk') return;
      sizes.push(Buffer.byteLength(JSON.stringify(m)));
      rebuilt = collect(m) ?? rebuilt;
      if (rebuilt?.type === 'call') ext.send({ type: 'result', id: rebuilt.id, result: { content: [{ type: 'text', text: 'got it' }] } });
    });
    // Quotes and non-ASCII text are the worst case for the encoded size.
    const payload = '"中'.repeat(900_000);
    const r = await client('S').call('javascript_tool', { text: payload });
    expect(r.content[0]).toMatchObject({ text: 'got it' });
    expect(sizes.length).toBeGreaterThan(3);
    expect(Math.max(...sizes)).toBeLessThan(MAX_HOST_TO_EXTENSION_BYTES);
    expect(rebuilt).toMatchObject({ type: 'call', args: { text: payload } });
    const huge = await client('S').call('javascript_tool', { text: 'x'.repeat(16 * 1024 * 1024) });
    expect(huge).toMatchObject({ isError: true, content: [{ text: expect.stringMatching(/limit is 15 MB/) }] });
  });

  it('tells the extension to stop when the caller times out or disconnects', async () => {
    const { ext, client } = await setup();
    ext.setOnCall(() => {});
    const calls = () => ext.received.filter((m) => m.type === 'call') as Array<{ id: number }>;
    const cancelled = () => ext.received.filter((m) => m.type === 'cancel').map((m) => (m as { id: number }).id);
    await client('A').call('slow', {});
    await waitFor(() => cancelled().includes(calls()[0]!.id));
    const b = client('B');
    void b.call('slow', {});
    await waitFor(() => calls().length === 2);
    b.close();
    await waitFor(() => cancelled().includes(calls()[1]!.id));
  });

  it('times out and reports a closed browser', async () => {
    const { ext, client } = await setup();
    ext.setOnCall(() => {});
    const c = client('S');
    const r = await c.call('slow', {});
    expect(r).toMatchObject({ isError: true, content: [{ text: expect.stringMatching(/timed out/) }] });
    const pending = c.call('slow', {});
    await new Promise((r) => setTimeout(r, 50));
    await host!.close();
    host = null;
    expect((await pending).content[0]).toMatchObject({ text: expect.stringMatching(/connection closed/) });
  });

  it('reports a helpful error when no browser is running', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dc-empty-'));
    const c = new BridgeClient({ runDir: dir, sessionId: 'S', client: 'test' });
    expect(await c.call('navigate', { url: 'x' })).toEqual({ isError: true, content: [{ type: 'text', text: NOT_CONNECTED_MESSAGE }] });
    expect((await c.status()).connected).toBe(false);
  });

  it('cleans sockets of dead processes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dc-stale-'));
    writeFileSync(join(dir, '999999.sock'), '');
    cleanStaleSockets(dir);
    expect(discoverSockets(dir)).toEqual([]);
  });
});

describe('side panel chat in the native host', () => {
  it('runs one agent per chat, forwards its events, and stops it when the browser goes away', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dc-chat-'));
    const ext = fakeExtension();
    const log: string[] = [];
    const host = await startNativeHost({
      input: ext.input,
      output: ext.output,
      runDir: dir,
      pid: process.pid,
      createAgent: ({ chatId, model, onEvent }) => ({
        start: async () => onEvent({ kind: 'ready', model }),
        prompt: async (text) => onEvent({ kind: 'text', text: `echo ${text}` }),
        cancel: () => log.push(`cancel ${chatId}`),
        stop: () => {
          log.push(`stop ${chatId}`);
          onEvent({ kind: 'ended', text: 'bye', error: false });
        },
      }),
    });
    const events = () => ext.received.filter((m) => m.type === 'chat_event');
    ext.send({ type: 'chat_start', chatId: 'a', deviceId: 'd', model: 'm' });
    ext.send({ type: 'chat_start', chatId: 'a', deviceId: 'd' });
    ext.send({ type: 'chat_prompt', chatId: 'a', text: 'hi' });
    ext.send({ type: 'chat_cancel', chatId: 'a' });
    await waitFor(() => events().length === 2);
    expect(events()).toEqual([
      { type: 'chat_event', chatId: 'a', event: { kind: 'ready', model: 'm' } },
      { type: 'chat_event', chatId: 'a', event: { kind: 'text', text: 'echo hi' } },
    ]);
    for (const chatId of ['b', 'c', 'd']) ext.send({ type: 'chat_start', chatId, deviceId: 'd' });
    await waitFor(() => events().some((m) => (m as { chatId: string }).chatId === 'd'));
    expect(events().at(-1)).toMatchObject({ chatId: 'd', event: { kind: 'ended', error: true } });
    await host.close();
    expect(log).toEqual(['cancel a', 'stop a', 'stop b', 'stop c']);
  });

  it('cannot be reached by MCP clients on the socket', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dc-chat-'));
    const ext = fakeExtension();
    let created = 0;
    const host = await startNativeHost({ input: ext.input, output: ext.output, runDir: dir, pid: process.pid, createAgent: () => (created++, { start: async () => {}, prompt: async () => {}, cancel: () => {}, stop: () => {} }) });
    const socket = connect(host.socketPath);
    await new Promise((r) => socket.once('connect', r));
    socket.write(encodeFrame({ type: 'chat_start', chatId: 'x', deviceId: 'd' }));
    await new Promise((r) => setTimeout(r, 60));
    expect(created).toBe(0);
    socket.destroy();
    await host.close();
  });
});
