/**
 * Wire protocol shared by the three processes:
 *
 *   Devin ──stdio/MCP──▶ MCP server ──unix socket──▶ native host ──native messaging──▶ extension
 *
 * Both the unix socket and Chrome native messaging carry 4-byte little-endian length-prefixed
 * UTF-8 JSON frames. Unlike Claude's bridge, every call carries an id so several Devin sessions
 * (and parallel calls within one) can share a single browser.
 */

export const NATIVE_HOST_NAME = 'com.devin.chrome_bridge';
export const PROTOCOL_VERSION = 1;

/** Chrome rejects native-host → extension messages larger than 1 MB. */
export const MAX_HOST_TO_EXTENSION_BYTES = 1024 * 1024;

export type TextContent = { type: 'text'; text: string };
export type ImageContent = { type: 'image'; data: string; mimeType: string };
export type ContentBlock = TextContent | ImageContent;

export interface ToolResult {
  content: ContentBlock[];
  isError?: boolean;
}

// ---- MCP server (client) ⇄ native host, over the unix socket ----

export type ClientToHost =
  | { type: 'hello'; sessionId: string; client: string; protocol: number }
  | { type: 'call'; id: number; tool: string; args: Record<string, unknown> }
  | { type: 'status' };

export type HostToClient =
  | { type: 'welcome'; protocol: number; hostPid: number; extension: ExtensionInfo | null }
  | { type: 'result'; id: number; result: ToolResult }
  | { type: 'status'; extension: ExtensionInfo | null; sessions: number };

// ---- native host ⇄ extension, over Chrome native messaging ----

export interface ExtensionInfo {
  version: string;
  browser: string;
}

export type HostToExtension =
  | { type: 'call'; id: number; sessionId: string; tool: string; args: Record<string, unknown> }
  | { type: 'session_opened'; sessionId: string; client: string }
  | { type: 'session_closed'; sessionId: string }
  | { type: 'pong' };

export type ExtensionToHost =
  | { type: 'hello'; extension: ExtensionInfo; protocol: number }
  | { type: 'result'; id: number; result: ToolResult }
  | { type: 'ping' };

export function textResult(text: string, isError = false): ToolResult {
  return isError ? { content: [{ type: 'text', text }], isError } : { content: [{ type: 'text', text }] };
}

export function errorResult(text: string): ToolResult {
  return textResult(text, true);
}
