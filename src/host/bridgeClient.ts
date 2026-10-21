import { readdirSync, statSync } from 'node:fs';
import { connect, type Socket } from 'node:net';
import { join } from 'node:path';
import {
  PROTOCOL_VERSION,
  errorResult,
  type ClientToHost,
  type ExtensionInfo,
  type HostToClient,
  type ToolResult,
} from '../shared/protocol.js';
import { encodeFrame, onFrames } from './framing.js';

export interface BridgeClientOptions {
  runDir: string;
  sessionId: string;
  client: string;
  /** Explicit socket path; skips discovery. */
  socketPath?: string;
  timeoutMs?: number;
}

export const NOT_CONNECTED_MESSAGE =
  'Devin for Chrome is not connected. Make sure Chrome is running with the "Devin for Chrome" extension enabled ' +
  '(click its toolbar icon to check the status), then retry. Diagnose with `devin-chrome doctor`.';

interface Connection {
  socket: Socket;
  welcome: Extract<HostToClient, { type: 'welcome' }>;
}

/** Newest first: the most recently started browser wins when several profiles run the extension. */
export function discoverSockets(dir: string): string[] {
  let names: string[];
  try {
    names = readdirSync(dir).filter((n) => n.endsWith('.sock'));
  } catch {
    return [];
  }
  return names
    .map((n) => join(dir, n))
    .map((p) => {
      try {
        return { p, t: statSync(p).mtimeMs };
      } catch {
        return null;
      }
    })
    .filter((x): x is { p: string; t: number } => x !== null)
    .sort((a, b) => b.t - a.t)
    .map((x) => x.p);
}

/** Used by the MCP server: forwards tool calls to whichever native host is currently running. */
export class BridgeClient {
  private conn: Promise<Connection> | null = null;
  private active: Socket | null = null;
  private pending = new Map<number, (r: ToolResult) => void>();
  private statusWaiters: Array<(s: Extract<HostToClient, { type: 'status' }>) => void> = [];
  private nextId = 1;

  constructor(private readonly opts: BridgeClientOptions) {}

  private connectTo(path: string): Promise<Connection> {
    return new Promise((resolve, reject) => {
      const socket = connect(path);
      let welcomed = false;
      const fail = (err: Error) => {
        if (!welcomed) reject(err);
      };
      socket.once('error', fail);
      socket.on('close', () => {
        if (!welcomed) return fail(new Error('closed before welcome'));
        if (this.active !== socket) return;
        this.active = null;
        this.conn = null;
        for (const [, resolveCall] of this.pending) resolveCall(errorResult('The browser connection closed while the call was running (Chrome exited or the extension reloaded).'));
        this.pending.clear();
      });
      onFrames(socket, (raw) => {
        const msg = raw as HostToClient;
        if (msg.type === 'welcome') {
          welcomed = true;
          socket.removeListener('error', fail);
          socket.on('error', () => {});
          resolve({ socket, welcome: msg });
        } else if (msg.type === 'result') {
          const r = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          r?.(msg.result);
        } else if (msg.type === 'status') {
          this.statusWaiters.shift()?.(msg);
        }
      });
      const hello: ClientToHost = { type: 'hello', sessionId: this.opts.sessionId, client: this.opts.client, protocol: PROTOCOL_VERSION };
      socket.write(encodeFrame(hello));
    });
  }

  private async connection(): Promise<Connection> {
    if (this.conn) return this.conn;
    const candidates = this.opts.socketPath ? [this.opts.socketPath] : discoverSockets(this.opts.runDir);
    const attempt = (async () => {
      // Prefer a host whose extension has said hello; keep a silent one only as a fallback.
      let fallback: Connection | null = null;
      for (const path of candidates) {
        try {
          const c = await this.connectTo(path);
          if (c.welcome.extension) {
            fallback?.socket.destroy();
            return c;
          }
          if (fallback) c.socket.destroy();
          else fallback = c;
        } catch {}
      }
      if (fallback) return fallback;
      throw new Error(NOT_CONNECTED_MESSAGE);
    })();
    this.conn = attempt;
    attempt.then(
      (c) => {
        this.active = c.socket;
      },
      () => {
        if (this.conn === attempt) this.conn = null;
      },
    );
    return attempt;
  }

  async call(tool: string, args: Record<string, unknown>): Promise<ToolResult> {
    let conn: Connection;
    try {
      conn = await this.connection();
    } catch (err) {
      return errorResult((err as Error).message);
    }
    const id = this.nextId++;
    const timeoutMs = this.opts.timeoutMs ?? 120_000;
    return new Promise<ToolResult>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve(errorResult(`Browser tool "${tool}" timed out after ${Math.round(timeoutMs / 1000)}s.`));
      }, timeoutMs);
      this.pending.set(id, (r) => {
        clearTimeout(timer);
        resolve(r);
      });
      const msg: ClientToHost = { type: 'call', id, tool, args };
      conn.socket.write(encodeFrame(msg));
    });
  }

  async status(): Promise<{ connected: boolean; extension: ExtensionInfo | null; sessions: number; hostPid?: number }> {
    let conn: Connection;
    try {
      conn = await this.connection();
    } catch {
      return { connected: false, extension: null, sessions: 0 };
    }
    const s = await new Promise<Extract<HostToClient, { type: 'status' }>>((resolve) => {
      this.statusWaiters.push(resolve);
      conn.socket.write(encodeFrame({ type: 'status' } satisfies ClientToHost));
    });
    return { connected: true, extension: s.extension, sessions: s.sessions, hostPid: conn.welcome.hostPid };
  }

  close(): void {
    void this.conn?.then((c) => c.socket.end()).catch(() => {});
    this.conn = null;
    this.active = null;
  }
}
