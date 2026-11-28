import { mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { BridgeClient } from '../../src/host/bridgeClient.js';
import { encodeFrame, onFrames } from '../../src/host/framing.js';
import { startNativeHost, type NativeHost } from '../../src/host/nativeHost.js';
import { safeName, saveImages } from '../../src/host/outputs.js';
import { PROTOCOL_VERSION, type ExtensionToHost, type HostToExtension } from '../../src/shared/protocol.js';

const hosts: NativeHost[] = [];
const clients: BridgeClient[] = [];
afterEach(async () => {
  clients.splice(0).forEach((c) => c.close());
  await Promise.all(hosts.splice(0).map((h) => h.close()));
});

async function browser(dir: string, pid: number, id: string) {
  const input = new PassThrough();
  const output = new PassThrough();
  const received: HostToExtension[] = [];
  const send = (m: ExtensionToHost) => input.write(encodeFrame(m));
  onFrames(output, (raw) => {
    const m = raw as HostToExtension;
    received.push(m);
    if (m.type === 'call') send({ type: 'result', id: m.id, result: { content: [{ type: 'text', text: `from ${id}` }] } });
  });
  const host = await startNativeHost({ input, output, runDir: dir, pid });
  hosts.push(host);
  send({ type: 'hello', protocol: PROTOCOL_VERSION, extension: { version: '1', browser: 'Chrome 1', deviceId: id, name: `Profile ${id}` } });
  await new Promise((r) => setTimeout(r, 20));
  return { received, send, host };
}

const client = (runDir: string) => {
  const c = new BridgeClient({ runDir, sessionId: 'S', client: 't', connectWaitMs: 2000 });
  clients.push(c);
  return c;
};
const text = (r: { content: Array<{ type: string; text?: string }> }) => r.content.map((c) => c.text ?? '').join('\n');

describe('several browsers', () => {
  // Socket names are pids; use live ones so that they are not cleaned up as stale.
  const setup = async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tr-'));
    const one = await browser(dir, process.pid, 'one');
    const two = await browser(dir, process.ppid, 'two');
    return { dir, one, two };
  };

  it('refuses to guess, then sticks to the selected one', async () => {
    const { dir, one, two } = await setup();
    const c = client(dir);
    expect(text(await c.call('find', {}))).toMatch(/2 browsers are connected/);
    const listed = text(await c.call('list_connected_browsers', {}));
    expect(listed).toContain('Profile one');
    expect(listed).toContain('Profile two');
    // Listing opens no session in either browser.
    for (const b of [one, two]) expect(b.received.some((m) => m.type === 'session_opened')).toBe(false);
    await c.call('select_browser', { deviceId: 'one' });
    expect(text(await c.call('find', {}))).toBe('from one');
    await c.call('select_browser', { deviceId: 'two' });
    expect(text(await c.call('find', {}))).toBe('from two');
    // If it goes away, nothing is silently sent to the other one.
    await two.host.close();
    await new Promise((r) => setTimeout(r, 30));
    expect(text(await c.call('find', {}))).toMatch(/no longer connected/);
  });

  it('switch_browser picks the one whose user clicks Connect and withdraws the other request', async () => {
    const { dir, one, two } = await setup();
    const c = client(dir);
    const switching = c.call('switch_browser', {});
    const request = async (b: typeof one) => {
      for (;;) {
        const m = b.received.find((x) => x.type === 'connect_request');
        if (m) return m as { requestId: number };
        await new Promise((r) => setTimeout(r, 10));
      }
    };
    await request(one);
    two.send({ type: 'connect_accept', requestId: (await request(two)).requestId });
    expect(text(await switching)).toContain('Profile two');
    await new Promise((r) => setTimeout(r, 30));
    expect(one.received.some((m) => m.type === 'connect_cancel')).toBe(true);
    expect(text(await c.call('find', {}))).toBe('from two');
  });
});

describe('saving images', () => {
  const image = (mimeType: string) => ({ type: 'image' as const, data: Buffer.from('x').toString('base64'), mimeType });

  it('writes a GIF to a file instead of returning it, without letting the name leave the folder', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tr-out-'));
    const args = { actions: [{ name: 'gif_creator', input: { action: 'export', filename: '../../.ssh/evil.gif' } }] };
    const first = await saveImages('browser_batch', args, { content: [image('image/gif')] }, dir);
    await saveImages('browser_batch', args, { content: [image('image/gif')] }, dir);
    expect(first.content).toEqual([{ type: 'text', text: `Saved to ${join(dir, 'evil.gif')}` }]);
    expect(readdirSync(dir).sort()).toEqual(['evil-1.gif', 'evil.gif']);
    expect(readFileSync(join(dir, 'evil.gif'), 'utf8')).toBe('x');
    expect(safeName('/etc/.hidden', 'f', '.gif')).toBe('hidden.gif');
  });

  it('keeps the screenshot and adds a path only when save_to_disk is set', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tr-out-'));
    const result = { content: [image('image/jpeg')] };
    expect(await saveImages('computer', { action: 'screenshot' }, result, dir)).toBe(result);
    const saved = await saveImages('computer', { action: 'screenshot', save_to_disk: true }, result, dir);
    expect(saved.content.map((c) => c.type)).toEqual(['image', 'text']);
    expect(readdirSync(dir)).toHaveLength(1);
  });
});
