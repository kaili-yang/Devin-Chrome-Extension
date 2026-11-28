import { readdirSync, statSync } from 'node:fs';
import { connect, type Socket } from 'node:net';
import { join } from 'node:path';
import {
  CALL_TIMEOUT_MS,
  PROTOCOL_VERSION,
  errorResult,
  textResult,
  type ClientToHost,
  type ExtensionInfo,
  type HostToClient,
  type ToolResult,
} from '../shared/protocol.js';
import { HOST_TOOLS } from '../shared/tools.js';
import { listBrowsers, waitForConnect, type FoundBrowser } from './browsers.js';
import { encodeFrame, onFrames } from './framing.js';

export interface BridgeClientOptions {
  runDir: string;
  sessionId: string;
  client: string;
  /** Explicit socket path; skips discovery. */
  socketPath?: string;
  timeoutMs?: number;
  /** deviceId of the browser to use, e.g. from DEVIN_CHROME_EXT_BROWSER. */
  deviceId?: string;
  connectWaitMs?: number;
  /** Stay on `deviceId`: listing and switching browsers are refused. */
  lockBrowser?: boolean;
}

export const NOT_CONNECTED_MESSAGE =
  'Devin Chrome Extension is not connected. Make sure Chrome is running with the "Devin Chrome Extension" extension enabled ' +
  '(click its toolbar icon to check the status), then retry. Diagnose with `devin-chrome-extension doctor`.';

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
  private selected: string | null;

  constructor(private readonly opts: BridgeClientOptions) {
    this.selected = opts.deviceId ?? null;
  }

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
    const attempt = (async () => {
      let candidates = this.opts.socketPath ? [this.opts.socketPath] : discoverSockets(this.opts.runDir);
      if (!this.opts.socketPath && (this.selected !== null || candidates.length > 1)) {
        const browsers = await listBrowsers(candidates);
        if (this.selected !== null) {
          // Never fall back to a different browser: it may be signed in to other accounts.
          candidates = browsers.filter((b) => b.deviceId === this.selected).map((b) => b.socketPath);
          if (!candidates.length) throw new Error('The selected browser is no longer connected. Call list_connected_browsers and select_browser.');
        } else if (browsers.length > 1) {
          throw new Error(
            `${browsers.length} browsers are connected (${browsers.map((b) => b.name).join(', ')}). ` +
              'Ask the user which one to use, then call select_browser with its deviceId (see list_connected_browsers), or call switch_browser.',
          );
        }
      }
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

  private async use(browser: FoundBrowser): Promise<ToolResult> {
    if (this.selected !== browser.deviceId) {
      this.close();
      this.selected = browser.deviceId;
    }
    return textResult(`This session now controls "${browser.name}" (${browser.browser}). Tab ids from another browser no longer apply; call tabs_context_mcp.`);
  }

  private async browserTool(tool: string, args: Record<string, unknown>): Promise<ToolResult> {
    if (this.opts.lockBrowser) return errorResult('This session is tied to the browser it was started from.');
    const browsers = await listBrowsers(discoverSockets(this.opts.runDir));
    if (!browsers.length) return errorResult(NOT_CONNECTED_MESSAGE);
    if (tool === 'list_connected_browsers') {
      return textResult(
        browsers.map((b) => `deviceId ${b.deviceId}: "${b.name}" (${b.browser}, extension ${b.version})${b.deviceId === this.selected ? ' (selected)' : ''}`).join('\n'),
      );
    }
    if (tool === 'select_browser') {
      const wanted = browsers.find((b) => b.deviceId === args.deviceId);
      return wanted ? this.use(wanted) : errorResult('No connected browser has that deviceId. Call list_connected_browsers.');
    }
    const chosen = await waitForConnect(browsers, this.opts.connectWaitMs ?? 100_000);
    return chosen ? this.use(chosen) : errorResult('Nobody clicked Connect in any browser.');
  }

  async call(tool: string, args: Record<string, unknown>): Promise<ToolResult> {
    if ((HOST_TOOLS as readonly string[]).includes(tool)) return this.browserTool(tool, args);
    let conn: Connection;
    try {
      conn = await this.connection();
    } catch (err) {
      return errorResult((err as Error).message);
    }
    const id = this.nextId++;
    const timeoutMs = this.opts.timeoutMs ?? CALL_TIMEOUT_MS;
    return new Promise<ToolResult>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        conn.socket.write(encodeFrame({ type: 'cancel', id } satisfies ClientToHost));
        resolve(
          errorResult(
            `Browser tool "${tool}" timed out after ${Math.round(timeoutMs / 1000)}s. It was told to stop, but a step already in progress may have taken effect; check the page before retrying.`,
          ),
        );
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
