/**
 * Everything that confines the side panel's Devin: its own config (none of the user's allow rules, hooks or
 * imported tools), private folders per session, deny rules, and a guard hook that fails closed.
 *
 * Devin's own hooks fail open (a crash or timeout lets the call run), so the hook command is a small shell
 * wrapper that turns every failure, including a hang, into "block".
 */

import { execFile } from 'node:child_process';
import { mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { MCP_SERVER_NAME } from './guard.js';

/** The wrapper gives up well before Devin's own hook timeout, which would let the call through. */
export const GUARD_SECONDS = 5;
export const HOOK_TIMEOUT_SECONDS = 30;

const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** Run `argv` with the hook's stdin; exit 0 only if it exits 0 in time, otherwise 2. POSIX sh. */
export function failClosed(argv: string[], seconds = GUARD_SECONDS): string {
  // fd 3 keeps stdin for the background command: sh gives asynchronous commands /dev/null otherwise.
  return (
    `exec 3<&0; ${argv.map(quote).join(' ')} <&3 3<&- & p=$!; ` +
    `( sleep ${seconds}; kill -9 $p ) >/dev/null 2>&1 3<&- & w=$!; ` +
    'wait $p; c=$?; kill $w 2>/dev/null; [ "$c" -eq 0 ] && exit 0; exit 2'
  );
}

/** Tools that are refused by Devin's own permission rules, independently of the hook. */
const DENIED = [
  'exec', 'edit', 'write', 'grep', 'glob', 'webfetch', 'web_search', 'apply_patch', 'notebook_read', 'notebook_edit',
  'get_output', 'write_to_process', 'kill_shell', 'run_subagent', 'read_subagent', 'skill', 'Write(/**)', 'Fetch(*://*/*)',
];

const IMPORT_SOURCES = ['agents_standard', 'cursor', 'windsurf', 'claude', 'copilot', 'codex', 'kiro', 'opencode', 'zed', 'cloud'];

export function lockedConfig(tempDir: string, hookCommand: string): Record<string, unknown> {
  return {
    version: 1,
    permissions: { allow: [`mcp__${MCP_SERVER_NAME}__*`, `Read(${tempDir}/**)`], deny: DENIED },
    subagents_enabled: false,
    // Do not import MCP servers, rules or hooks from other tools or from the cloud account.
    read_config_from: Object.fromEntries(IMPORT_SOURCES.map((s) => [s, false])),
    shell: { setup_complete: true },
    hooks: { PreToolUse: [{ matcher: '', hooks: [{ type: 'command', command: hookCommand, timeout: HOOK_TIMEOUT_SECONDS }] }] },
  };
}

export interface Workspace {
  root: string;
  configHome: string;
  tempDir: string;
  workDir: string;
  hookCommand: string;
}

const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function sessionRoot(agentDir: string, sessionId: string): string {
  if (!SESSION_ID.test(sessionId)) throw new Error('Invalid session id');
  return join(agentDir, 'sessions', sessionId);
}

/** `guardArgv(tempDir)` is the command that implements the allow rule (normally `devin-chrome-extension guard <tempDir>`). */
export function createWorkspace(agentDir: string, sessionId: string, guardArgv: (tempDir: string) => string[]): Workspace {
  const root = sessionRoot(agentDir, sessionId);
  for (const sub of ['config/devin', 'tmp', 'work']) mkdirSync(join(root, sub), { recursive: true, mode: 0o700 });
  const real = realpathSync(root);
  const tempDir = join(real, 'tmp');
  const hookCommand = failClosed(guardArgv(tempDir));
  const configHome = join(real, 'config');
  writeFileSync(join(configHome, 'devin', 'config.json'), JSON.stringify(lockedConfig(tempDir, hookCommand), null, 2), { mode: 0o600 });
  return { root: real, configHome, tempDir, workDir: join(real, 'work'), hookCommand };
}

/** Removes only this session's own folder; it holds page content that Devin spilled to disk. */
export function removeWorkspace(agentDir: string, sessionId: string): void {
  rmSync(sessionRoot(agentDir, sessionId), { recursive: true, force: true });
}

function runHook(command: string, stdin: string): Promise<number> {
  return new Promise((resolve) => {
    const child = execFile('/bin/sh', ['-c', command], { timeout: (GUARD_SECONDS + 5) * 1000 }, (err) => {
      const code = (err as { code?: unknown } | null)?.code;
      resolve(!err ? 0 : typeof code === 'number' ? code : -1);
    });
    child.stdin?.on('error', () => {});
    child.stdin?.end(stdin);
  });
}

/**
 * Prove the installed hook works before starting an agent behind it: it must let a browser tool through and
 * refuse a file outside the temp folder. A broken install must stop here, not run unguarded.
 */
export async function preflight(ws: Workspace): Promise<void> {
  const outside = join(ws.workDir, 'preflight.txt');
  writeFileSync(outside, 'x');
  const cases: Array<[string, unknown, number]> = [
    ['a browser tool', { tool_name: `mcp__${MCP_SERVER_NAME}__read_page`, tool_input: {} }, 0],
    ['a file outside the temp folder', { tool_name: 'read', tool_input: { file_path: outside } }, 2],
    ['a shell command', { tool_name: 'exec', tool_input: { command: 'true' } }, 2],
  ];
  try {
    for (const [what, input, want] of cases) {
      const got = await runHook(ws.hookCommand, JSON.stringify(input));
      if (got !== want) {
        throw new Error(`Safety check failed: the tool guard answered ${got} instead of ${want} for ${what}. The agent was not started.`);
      }
    }
  } finally {
    rmSync(outside, { force: true });
  }
}
