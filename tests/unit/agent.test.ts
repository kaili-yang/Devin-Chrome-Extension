import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { findDevin, isModelName } from '../../src/host/agent/factory.js';
import { isAllowedCall, runGuard } from '../../src/host/agent/guard.js';
import { createWorkspace, failClosed, preflight, removeWorkspace } from '../../src/host/agent/lockdown.js';
import { AgentSession, type AgentOptions } from '../../src/host/agent/session.js';
import type { ChatEvent } from '../../src/shared/chat.js';

const temp = () => mkdtempSync(join(tmpdir(), 'tr-agent-'));
const ID = '11111111-2222-3333-4444-555555555555';

describe('allow rule', () => {
  const root = temp();
  const tmp = join(root, 'tmp');
  mkdirSync(join(tmp, 'devin-overflows-501'), { recursive: true });
  writeFileSync(join(tmp, 'devin-overflows-501/content.txt'), 'x');
  writeFileSync(join(root, 'secret.txt'), 's');
  symlinkSync(join(root, 'secret.txt'), join(tmp, 'link.txt'));
  mkdirSync(`${tmp}-sibling`);
  writeFileSync(`${tmp}-sibling/a.txt`, 'x');

  it('lets through the browser tools and Devin reading back its own overflow files', () => {
    expect(isAllowedCall('mcp__devin-chrome-extension__navigate', {}, tmp)).toBe(true);
    expect(isAllowedCall('mcp_list_tools', { server_name: 'devin-chrome-extension' }, tmp)).toBe(true);
    expect(isAllowedCall('read', { file_path: join(tmp, 'devin-overflows-501/content.txt') }, tmp)).toBe(true);
  });

  it.each([
    ['a path that climbs out again, as real Devin tried', { file_path: `${tmp}/devin-overflows-501/../../secret.txt` }],
    ['a symlink pointing out', { file_path: join(tmp, 'link.txt') }],
    ['a folder that only shares the prefix', { file_path: `${tmp}-sibling/a.txt` }],
    ['a file elsewhere', { file_path: join(root, 'secret.txt') }],
    ['the folder itself', { file_path: tmp }],
    ['a missing file', { file_path: join(tmp, 'nope') }],
    ['no path', {}],
  ])('refuses reading %s', (_what, input) => {
    expect(isAllowedCall('read', input, tmp)).toBe(false);
  });

  it('refuses every other tool, other MCP servers and unnamed calls', () => {
    for (const [name, input] of [
      ['exec', {}], ['edit', {}], ['grep', {}], ['request_scope', {}], ['mcp_read_resource', { server_name: 'devin-chrome-extension' }],
      ['mcp_call_tool', { server_name: 'other' }], ['mcp_list_tools', {}], ['mcp__other__tool', {}], ['mcp__devin-chrome-extension_evil__x', {}], [undefined, {}],
    ] as const) {
      expect(isAllowedCall(name, input, tmp), String(name)).toBe(false);
    }
  });

  it('blocks when anything about the hook input is wrong', () => {
    for (const stdin of ['', 'not json', '{}', '{"tool_name":"exec"}']) expect(runGuard(tmp, () => stdin).code).toBe(2);
    expect(runGuard(undefined, () => '{"tool_name":"mcp__devin-chrome-extension__find"}').code).toBe(2);
    expect(runGuard(tmp, () => { throw new Error('closed'); }).code).toBe(2);
    expect(runGuard(tmp, () => '{"tool_name":"mcp__devin-chrome-extension__find"}').code).toBe(0);
  });
});

describe('fail-closed hook wrapper', () => {
  const script = (body: string) => {
    const path = join(temp(), 'g.mjs');
    writeFileSync(path, body);
    return [process.execPath, path];
  };
  const exitOf = (command: string, input = '{}') => {
    try {
      execFileSync('/bin/sh', ['-c', command], { input, stdio: ['pipe', 'pipe', 'pipe'] });
      return 0;
    } catch (err) {
      return (err as { status: number }).status;
    }
  };

  it('passes the hook input through and keeps an explicit allow', () => {
    const guard = script("import {readFileSync} from 'node:fs'; process.exit(readFileSync(0,'utf8') === 'yes' ? 0 : 2)");
    expect(exitOf(failClosed(guard), 'yes')).toBe(0);
    expect(exitOf(failClosed(guard), 'no')).toBe(2);
  });

  it.each([
    ['crashes', () => script('throw new Error("boom")')],
    ['exits with another code', () => script('process.exit(1)')],
    ['is missing', () => [process.execPath, '/nonexistent/guard.mjs']],
    ['has no node to run it', () => ['/nonexistent/node', 'x']],
    ['hangs', () => script('setInterval(() => {}, 1000)')],
  ])('turns a guard that %s into "block"', (_what, argv) => {
    expect(exitOf(failClosed(argv(), 1))).toBe(2);
  });
});

describe('session workspace', () => {
  it('writes a config with none of the user settings, and refuses odd session ids', () => {
    const dir = temp();
    const ws = createWorkspace(dir, ID, (t) => ['/bin/echo', t]);
    const config = JSON.parse(readFileSync(join(ws.configHome, 'devin/config.json'), 'utf8'));
    expect(config.permissions.allow).toEqual(['mcp__devin-chrome-extension__*', `Read(${ws.tempDir}/**)`]);
    expect(config.permissions.deny).toEqual(expect.arrayContaining(['exec', 'edit', 'write', 'grep', 'glob', 'webfetch', 'run_subagent']));
    expect(Object.values(config.read_config_from).every((v) => v === false)).toBe(true);
    expect(config.hooks.PreToolUse[0].matcher).toBe('');
    for (const bad of ['..', '../..', 'abc', '', `${ID}/..`]) {
      expect(() => createWorkspace(dir, bad, () => [])).toThrow(/Invalid session id/);
      expect(() => removeWorkspace(dir, bad)).toThrow(/Invalid session id/);
    }
    removeWorkspace(dir, ID);
    expect(existsSync(ws.root)).toBe(false);
    expect(existsSync(dir)).toBe(true);
  });

  it('preflight accepts a working guard and rejects one that allows too much or nothing', async () => {
    const guardFrom = (body: string) => {
      const path = join(temp(), 'g.mjs');
      writeFileSync(path, body);
      return () => [process.execPath, path];
    };
    const good = guardFrom("import {readFileSync} from 'node:fs'; const i = JSON.parse(readFileSync(0,'utf8')); process.exit(i.tool_name.startsWith('mcp__devin-chrome-extension__') ? 0 : 2)");
    await expect(preflight(createWorkspace(temp(), ID, good))).resolves.toBeUndefined();
    await expect(preflight(createWorkspace(temp(), ID, guardFrom('process.exit(0)')))).rejects.toThrow(/not started/);
    await expect(preflight(createWorkspace(temp(), ID, () => ['/nonexistent']))).rejects.toThrow(/not started/);
  });
});

/** Plays `devin acp`. */
function fakeDevin() {
  const proc = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), killed: [] as string[], kill: (s: string) => proc.killed.push(s) });
  const received: any[] = [];
  const say = (m: object) => proc.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...m })}\n`);
  let buffer = '';
  proc.stdin.on('data', (d) => {
    buffer += d;
    for (let i; (i = buffer.indexOf('\n')) >= 0; buffer = buffer.slice(i + 1)) {
      const m = JSON.parse(buffer.slice(0, i));
      received.push(m);
      if (m.method === 'initialize') say({ id: m.id, result: { protocolVersion: 1 } });
      if (m.method === 'session/new') say({ id: m.id, result: { sessionId: 's1', configOptions: [{ id: 'model', category: 'model', currentValue: 'm1' }] } });
    }
  });
  const update = (u: object) => say({ method: 'session/update', params: { sessionId: 's1', update: u } });
  return { proc, received, say, update };
}

async function startSession(over: Partial<AgentOptions> = {}) {
  const devin = fakeDevin();
  const events: ChatEvent[] = [];
  const spawned: Array<{ command: string; args: string[]; options: { cwd: string; env: NodeJS.ProcessEnv } }> = [];
  const agentDir = temp();
  const guardPath = join(temp(), 'g.mjs');
  writeFileSync(guardPath, "import {readFileSync} from 'node:fs'; const i = JSON.parse(readFileSync(0,'utf8')); process.exit(i.tool_name.startsWith('mcp__devin-chrome-extension__') ? 0 : 2)");
  const session = new AgentSession({
    agentDir,
    sessionId: ID,
    devinPath: '/x/devin',
    guardArgv: () => [process.execPath, guardPath],
    mcpServer: () => ({ name: 'devin-chrome-extension', command: 'node', args: [], env: [] }),
    onEvent: (e) => events.push(e),
    spawnAgent: (command, args, options) => {
      spawned.push({ command, args, options });
      return devin.proc as never;
    },
    ...over,
  });
  await session.start();
  const settle = () => new Promise((r) => setTimeout(r, 20));
  return { session, devin, events, spawned, agentDir, settle };
}

const toolUpdate = (id: string, name: string | undefined, status: string, rawInput?: object, title = name) => ({
  sessionUpdate: 'tool_call_update', toolCallId: id, status, title, rawInput, _meta: name ? { 'cognition.ai/inferenceToolName': name } : undefined,
});

describe('agent session', () => {
  it('starts Devin with a private config and temp folder, offering no files or terminal', async () => {
    process.env.DEVIN_CHROME_EXT_LEAK_CHECK = 'should not reach the agent';
    const { devin, spawned, events, session } = await startSession({ model: 'swe-2' });
    delete process.env.DEVIN_CHROME_EXT_LEAK_CHECK;
    expect(spawned[0]!.args).toEqual(['acp', '--model', 'swe-2']);
    const env = spawned[0]!.options.env;
    expect(env.XDG_CONFIG_HOME).toContain(`${ID}/config`);
    expect(env.TMPDIR).toContain(`${ID}/tmp`);
    expect(env.DEVIN_CHROME_EXT_LEAK_CHECK).toBeUndefined();
    expect(devin.received[0].params.clientCapabilities).toEqual({ fs: { readTextFile: false, writeTextFile: false }, terminal: false });
    expect(events).toContainEqual({ kind: 'ready', model: 'swe-2' });
    session.stop();
  });

  it('streams the reply and tool activity, and rejects every permission request', async () => {
    const { session, devin, events, settle } = await startSession();
    const turn = session.prompt('hi');
    devin.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hello' } });
    devin.update(toolUpdate('1', 'mcp__devin-chrome-extension__navigate', 'completed', {}, 'Called navigate'));
    devin.say({ id: 99, method: 'session/request_permission', params: { toolCall: { title: 'Run rm' }, options: [{ optionId: 'y', kind: 'allow_once' }, { optionId: 'n', kind: 'reject_once' }] } });
    devin.say({ id: 100, method: 'fs/read_text_file', params: { path: '/etc/passwd' } });
    await settle();
    expect(devin.received).toContainEqual({ jsonrpc: '2.0', id: 99, result: { outcome: { outcome: 'selected', optionId: 'n' } } });
    expect(devin.received.find((m) => m.id === 100).error).toBeDefined();
    devin.say({ id: devin.received.find((m) => m.method === 'session/prompt').id, result: { stopReason: 'end_turn' } });
    await turn;
    expect(events).toContainEqual({ kind: 'text', text: 'hello' });
    expect(events).toContainEqual({ kind: 'tool', id: '1', title: 'Called navigate', status: 'completed' });
    expect(events.at(-1)).toEqual({ kind: 'turn_end', reason: 'end_turn' });
    expect(devin.proc.killed).toEqual([]);
    session.stop();
  });

  it.each([
    ['Devin reports the guard hook failed', { sessionUpdate: 'tool_call', toolCallId: 'h', title: 'Hook failed: exit 1 (pre_tool)', status: 'failed' }],
    ['a shell command completed', toolUpdate('2', 'exec', 'completed', { command: 'id' })],
    ['a file outside the temp folder was read', toolUpdate('3', 'read', 'completed', { file_path: '/etc/hosts' })],
    ['another MCP server was used', toolUpdate('4', 'mcp_call_tool', 'completed', { server_name: 'other' })],
    ['a call has no tool name', toolUpdate('5', undefined, 'completed', {}, 'Did something')],
  ])('kills the agent at once when %s', async (_what, update) => {
    const { devin, events, agentDir, settle } = await startSession();
    devin.update(update);
    devin.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'LEAK' } });
    devin.proc.stdout.write('');
    await settle();
    expect(devin.proc.killed).toEqual(['SIGKILL']);
    expect(events.at(-1)).toMatchObject({ kind: 'ended', error: true, text: expect.stringMatching(/^Safety stop/) });
    expect(events.some((e) => e.kind === 'text')).toBe(false);
    expect(existsSync(join(agentDir, 'sessions', ID))).toBe(false);
  });

  it('labels Devin reading back its own large result, so it does not look like a file of the user', async () => {
    const { session, devin, events, agentDir, settle } = await startSession();
    const dir = join(agentDir, 'sessions', ID, 'tmp/devin-overflows-1');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'content.txt'), 'x');
    devin.update(toolUpdate('7', 'read', 'completed', { file_path: join(dir, 'content.txt') }, 'Read file'));
    await settle();
    expect(events).toContainEqual({ kind: 'tool', id: '7', title: 'Reading a large browser result', status: 'completed' });
    expect(devin.proc.killed).toEqual([]);
    session.stop();
  });

  it('does not stop for a call the rules refused', async () => {
    const { session, devin, events, settle } = await startSession();
    devin.update({ sessionUpdate: 'tool_call', toolCallId: 'h', title: 'Hook block: guard (pre_tool)', status: 'failed' });
    devin.update(toolUpdate('2', 'exec', 'failed', { command: 'id' }, 'Run command'));
    await settle();
    expect(devin.proc.killed).toEqual([]);
    expect(events.filter((e) => e.kind === 'tool')).toHaveLength(1);
    session.stop();
  });

  it('does not start Devin at all when the guard fails its check', async () => {
    const { spawned, events } = await startSession({ guardArgv: () => ['/nonexistent'] });
    expect(spawned).toEqual([]);
    expect(events.at(-1)).toMatchObject({ kind: 'ended', error: true, text: expect.stringMatching(/not started/) });
  });
});

describe('finding Devin', () => {
  it('prefers the path saved at install time and only accepts executables', () => {
    const home = temp();
    const state = join(home, 'state');
    mkdirSync(join(home, '.local/bin'), { recursive: true });
    mkdirSync(state);
    const fallback = join(home, '.local/bin/devin');
    const saved = join(home, 'devin-saved');
    expect(findDevin(state, {}, home)).toBe(['/usr/local/bin/devin', '/opt/homebrew/bin/devin'].find((p) => existsSync(p)) ?? null);
    for (const p of [fallback, saved]) writeFileSync(p, '#!/bin/sh\n');
    chmodSync(fallback, 0o755);
    writeFileSync(join(state, 'agent.json'), JSON.stringify({ devinPath: saved }));
    expect(findDevin(state, {}, home)).toBe(fallback);
    chmodSync(saved, 0o755);
    expect(findDevin(state, {}, home)).toBe(saved);
  });

  it('never lets a model name become another command line option', () => {
    expect(isModelName('swe-2-flash-medium')).toBe(true);
    for (const bad of ['--permission-mode=bypass', '-x', 'a b', 'a;b', '', 'x'.repeat(80)]) expect(isModelName(bad), bad).toBe(false);
  });
});
