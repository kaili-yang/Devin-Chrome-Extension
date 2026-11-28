/**
 * What the side panel agent may do: use the Devin Chrome Extension browser tools, and read back large tool results that Devin
 * itself wrote into the session's private temp folder. Everything else is refused.
 *
 * The same rule is applied twice: before a call, by the PreToolUse hook (`devin-chrome-extension guard`), and after it, by the
 * session watchdog, which ends the agent if anything outside the rule ever ran.
 */

import { readFileSync, realpathSync } from 'node:fs';
import { sep } from 'node:path';

export const MCP_SERVER_NAME = 'devin-chrome-extension';

export function isAllowedCall(name: unknown, args: unknown, tempDir: string): boolean {
  if (typeof name !== 'string') return false;
  const input = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>;
  if (name.startsWith(`mcp__${MCP_SERVER_NAME}__`)) return true;
  if (name === 'mcp_list_tools' || name === 'mcp_call_tool') return input.server_name === MCP_SERVER_NAME;
  if (name === 'read') {
    if (typeof input.file_path !== 'string') return false;
    try {
      // Real paths, so that neither ".." nor a symlink can leave the folder.
      return realpathSync(input.file_path).startsWith(realpathSync(tempDir) + sep);
    } catch {
      return false;
    }
  }
  return false;
}

export const BLOCK_REASON = 'Only the Devin Chrome Extension browser tools are available in this session.';

/** The hook body: exit code 0 lets the call run, 2 blocks it. Any failure blocks. */
export function runGuard(tempDir: string | undefined, stdin: () => string = () => readFileSync(0, 'utf8')): { code: 0 | 2; output: string } {
  try {
    if (!tempDir) throw new Error('no temp folder given');
    const input = JSON.parse(stdin()) as { tool_name?: unknown; tool_input?: unknown };
    if (isAllowedCall(input.tool_name, input.tool_input, tempDir)) return { code: 0, output: '' };
  } catch {}
  return { code: 2, output: JSON.stringify({ decision: 'block', reason: BLOCK_REASON }) };
}
