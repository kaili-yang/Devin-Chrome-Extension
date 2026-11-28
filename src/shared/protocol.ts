/**
 * Wire protocol shared by the three processes:
 *
 *   Devin ──stdio/MCP──▶ MCP server ──unix socket──▶ native host ──native messaging──▶ extension
 *
 * Both the unix socket and Chrome native messaging carry 4-byte little-endian length-prefixed
 * UTF-8 JSON frames. Every call carries an id, so several Devin sessions
 * (and parallel calls within one) can share a single browser.
 */

import type { ChatCommand, ChatNotice } from './chat.js';

export const NATIVE_HOST_NAME = 'io.github.kaili_yang.devin_chrome_extension';
/** Names used before the rename; install and uninstall remove their manifests. */
export const LEGACY_HOST_NAMES = ['com.devin.chrome_bridge', 'io.github.kaili_yang.tabrein'] as const;
export const PROTOCOL_VERSION = 3;

/**
 * Ids the Chrome Web Store assigned to published builds. The store package drops the manifest `key`,
 * so its id differs from the unpacked one and the native host must allow it explicitly.
 */
export const STORE_EXTENSION_IDS: readonly string[] = ['jkkbjjckalbkchkgkjmbnggengbhjihl'];

/** Chrome rejects native-host → extension messages larger than 1 MB, so bigger calls are sent in pieces. */
export const MAX_HOST_TO_EXTENSION_BYTES = 1024 * 1024;
/** Characters per piece. Escaping and UTF-8 can triple the size, which must still fit in one message. */
export const CHUNK_CHARS = 256 * 1024;
/** Largest call accepted in total (a 10 MB upload is about 13.4 MB of base64). */
export const MAX_CALL_BYTES = 15 * 1024 * 1024;

/** How long the MCP server waits for a call. */
export const CALL_TIMEOUT_MS = 120_000;
/** How long the extension may spend on it, leaving room to send the answer back. */
export const CALL_BUDGET_MS = 105_000;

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
  | { type: 'cancel'; id: number }
  | { type: 'status' }
  /** Show a Connect button in this browser (switch_browser). */
  | { type: 'connect_request' };

export type HostToClient =
  | { type: 'welcome'; protocol: number; hostPid: number; extension: ExtensionInfo | null }
  | { type: 'result'; id: number; result: ToolResult }
  | { type: 'status'; extension: ExtensionInfo | null; sessions: number }
  | { type: 'connect_accepted' };

// ---- native host ⇄ extension, over Chrome native messaging ----

export interface ExtensionInfo {
  version: string;
  browser: string;
  /** Stable per browser profile. */
  deviceId: string;
  /** What the user calls this browser. */
  name: string;
}

export type HostToExtension =
  | { type: 'call'; id: number; sessionId: string; tool: string; args: Record<string, unknown> }
  | { type: 'chunk'; id: number; seq: number; total: number; data: string }
  | { type: 'cancel'; id: number }
  | { type: 'connect_request'; requestId: number }
  | { type: 'connect_cancel'; requestId: number }
  | { type: 'session_opened'; sessionId: string; client: string }
  | ChatNotice
  | { type: 'session_closed'; sessionId: string }
  | { type: 'pong' };

export type ExtensionToHost =
  | { type: 'hello'; extension: ExtensionInfo; protocol: number }
  | { type: 'result'; id: number; result: ToolResult }
  | { type: 'connect_accept'; requestId: number }
  | ChatCommand
  | { type: 'ping' };

export function textResult(text: string, isError = false): ToolResult {
  return isError ? { content: [{ type: 'text', text }], isError } : { content: [{ type: 'text', text }] };
}

export function errorResult(text: string): ToolResult {
  return textResult(text, true);
}

/** Split a message too large for one native-messaging frame. */
export function toChunks(id: number, json: string): Array<Extract<HostToExtension, { type: 'chunk' }>> {
  const total = Math.ceil(json.length / CHUNK_CHARS);
  return Array.from({ length: total }, (_, seq) => ({ type: 'chunk', id, seq, total, data: json.slice(seq * CHUNK_CHARS, (seq + 1) * CHUNK_CHARS) }));
}

/** Reassembles chunks; returns the message once its last piece has arrived. */
export function chunkCollector(): (chunk: Extract<HostToExtension, { type: 'chunk' }>) => HostToExtension | null {
  const parts = new Map<number, string[]>();
  return ({ id, seq, total, data }) => {
    const mine = parts.get(id) ?? [];
    if (seq !== mine.length) {
      parts.delete(id);
      return null;
    }
    mine.push(data);
    parts.set(id, mine);
    if (mine.length < total) return null;
    parts.delete(id);
    return JSON.parse(mine.join('')) as HostToExtension;
  };
}
