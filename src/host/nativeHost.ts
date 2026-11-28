import { chmodSync, mkdirSync, readdirSync, unlinkSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { join } from 'node:path';
import {
  MAX_CALL_BYTES,
  MAX_HOST_TO_EXTENSION_BYTES,
  PROTOCOL_VERSION,
  errorResult,
  toChunks,
  type ClientToHost,
  type ExtensionInfo,
  type ExtensionToHost,
  type HostToClient,
  type HostToExtension,
} from '../shared/protocol.js';
import type { AgentFactory, ChatAgent } from './agent/factory.js';
import type { ChatCommand } from '../shared/chat.js';
import { encodeFrame, onFrames } from './framing.js';

export interface NativeHostOptions {
  input: NodeJS.ReadableStream;
  output: NodeJS.WritableStream;
  runDir: string;
  pid?: number;
  log?: (line: string) => void;
  /** Runs the side panel's agent. Only the extension, over native messaging, can ask for one. */
  createAgent?: AgentFactory;
}

const MAX_CHATS = 3;

interface Client {
  socket: Socket;
  protocol: number;
  sessionId: string | null;
  client: string;
}

interface Pending {
  client: Client;
  clientCallId: number;
}

export interface NativeHost {
  socketPath: string;
  server: Server;
  close(): Promise<void>;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Remove sockets left behind by native hosts that crashed. */
export function cleanStaleSockets(dir: string): void {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of entries) {
    const pid = Number(name.replace(/\.sock$/, ''));
    if (name.endsWith('.sock') && Number.isInteger(pid) && !isAlive(pid)) {
      try {
        unlinkSync(join(dir, name));
      } catch {}
    }
  }
}

/**
 * Spawned by Chrome when the extension calls `chrome.runtime.connectNative`. Speaks native messaging
 * on stdio and exposes a unix socket that any number of MCP servers (one per Devin session) connect
 * to. Call ids are rewritten so concurrent calls from different sessions never collide.
 */
export async function startNativeHost(opts: NativeHostOptions): Promise<NativeHost> {
  const log = opts.log ?? (() => {});
  const pid = opts.pid ?? process.pid;
  mkdirSync(opts.runDir, { recursive: true, mode: 0o700 });
  chmodSync(opts.runDir, 0o700);
  cleanStaleSockets(opts.runDir);
  const socketPath = join(opts.runDir, `${pid}.sock`);
  try {
    unlinkSync(socketPath);
  } catch {}

  let extension: ExtensionInfo | null = null;
  let extensionProtocol: number | null = null;
  const mismatch = (who: string, theirs: number) =>
    errorResult(
      `Version mismatch: the ${who} speaks protocol ${theirs}, this native host speaks ${PROTOCOL_VERSION}. ` +
        'Update the older side (extension or local devin-chrome-extension helper), then restart Chrome and Devin.',
    );
  const clients = new Set<Client>();
  const pending = new Map<number, Pending>();
  let nextId = 1;
  const connectRequests = new Map<number, Client>();

  const toExtension = (msg: HostToExtension) => opts.output.write(encodeFrame(msg));
  const toClient = (client: Client, msg: HostToClient) => {
    if (!client.socket.destroyed) client.socket.write(encodeFrame(msg));
  };

  const chats = new Map<string, ChatAgent>();
  const stopChats = () => {
    for (const agent of [...chats.values()]) agent.stop();
    chats.clear();
  };

  const handleChat = (msg: ChatCommand) => {
    const { chatId } = msg;
    const emit = (event: Parameters<Parameters<AgentFactory>[0]['onEvent']>[0]) => {
      if (event.kind === 'ended') chats.delete(chatId);
      toExtension({ type: 'chat_event', chatId, event });
    };
    if (msg.type === 'chat_start') {
      if (chats.has(chatId)) return;
      if (!opts.createAgent) return emit({ kind: 'ended', text: 'This helper cannot run the side panel agent.', error: true });
      if (chats.size >= MAX_CHATS) return emit({ kind: 'ended', text: 'Too many conversations are open. Close one first.', error: true });
      const agent = opts.createAgent({ chatId, deviceId: msg.deviceId, model: msg.model, onEvent: emit });
      chats.set(chatId, agent);
      void agent.start();
      return;
    }
    const agent = chats.get(chatId);
    if (!agent) return;
    if (msg.type === 'chat_prompt') void agent.prompt(msg.text);
    else if (msg.type === 'chat_cancel') agent.cancel();
    else agent.stop();
  };

  onFrames(
    opts.input,
    (raw) => {
      const msg = raw as ExtensionToHost;
      switch (msg.type) {
        case 'hello':
          extension = msg.extension;
          extensionProtocol = msg.protocol;
          log(`extension hello ${JSON.stringify(msg.extension)}`);
          // Re-announce sessions that connected before the extension said hello (e.g. after a reload).
          for (const c of clients) if (c.sessionId) toExtension({ type: 'session_opened', sessionId: c.sessionId, client: c.client });
          break;
        case 'ping':
          toExtension({ type: 'pong' });
          break;
        case 'chat_start':
        case 'chat_prompt':
        case 'chat_cancel':
        case 'chat_stop':
          handleChat(msg);
          break;
        case 'connect_accept': {
          const waiting = connectRequests.get(msg.requestId);
          connectRequests.delete(msg.requestId);
          if (waiting) toClient(waiting, { type: 'connect_accepted' });
          break;
        }
        case 'result': {
          const p = pending.get(msg.id);
          if (!p) return;
          pending.delete(msg.id);
          toClient(p.client, { type: 'result', id: p.clientCallId, result: msg.result });
          break;
        }
      }
    },
    (err) => log(`bad frame from extension: ${err.message}`),
  );

  const handleClientMessage = (client: Client, msg: ClientToHost) => {
    switch (msg.type) {
      case 'connect_request': {
        const requestId = nextId++;
        connectRequests.set(requestId, client);
        toExtension({ type: 'connect_request', requestId });
        break;
      }
      case 'cancel':
        for (const [id, p] of pending) {
          if (p.client !== client || p.clientCallId !== msg.id) continue;
          pending.delete(id);
          toExtension({ type: 'cancel', id });
        }
        break;
      case 'hello':
        client.sessionId = msg.sessionId;
        client.client = msg.client;
        client.protocol = msg.protocol;
        log(`client hello session=${msg.sessionId} client=${msg.client}`);
        toClient(client, { type: 'welcome', protocol: PROTOCOL_VERSION, hostPid: pid, extension });
        toExtension({ type: 'session_opened', sessionId: msg.sessionId, client: msg.client });
        break;
      case 'status':
        toClient(client, { type: 'status', extension, sessions: [...clients].filter((c) => c.sessionId).length });
        break;
      case 'call': {
        if (!client.sessionId) {
          toClient(client, { type: 'result', id: msg.id, result: errorResult('Protocol error: hello required before call.') });
          return;
        }
        const refusal =
          client.protocol !== PROTOCOL_VERSION
            ? mismatch('MCP server', client.protocol)
            : extensionProtocol !== null && extensionProtocol !== PROTOCOL_VERSION
              ? mismatch('extension', extensionProtocol)
              : null;
        if (refusal) {
          toClient(client, { type: 'result', id: msg.id, result: refusal });
          return;
        }
        const id = nextId++;
        const frame: HostToExtension = { type: 'call', id, sessionId: client.sessionId, tool: msg.tool, args: msg.args };
        const size = Buffer.byteLength(JSON.stringify(frame));
        if (size > MAX_CALL_BYTES) {
          toClient(client, {
            type: 'result',
            id: msg.id,
            result: errorResult(`Request is ${Math.round(size / 1024)} KB; the limit is ${MAX_CALL_BYTES / 1024 / 1024} MB.`),
          });
          return;
        }
        pending.set(id, { client, clientCallId: msg.id });
        // Leave a margin below Chrome's limit for the framing itself.
        if (size < MAX_HOST_TO_EXTENSION_BYTES - 1024) toExtension(frame);
        else for (const chunk of toChunks(id, JSON.stringify(frame))) toExtension(chunk);
        break;
      }
    }
  };

  const server = createServer((socket) => {
    const client: Client = { socket, protocol: PROTOCOL_VERSION, sessionId: null, client: 'unknown' };
    clients.add(client);
    onFrames(
      socket,
      (raw) => handleClientMessage(client, raw as ClientToHost),
      (err) => {
        log(`bad frame from client: ${err.message}`);
        socket.destroy();
      },
    );
    socket.on('error', () => {});
    socket.on('close', () => {
      clients.delete(client);
      for (const [requestId, waiting] of connectRequests) {
        if (waiting !== client) continue;
        connectRequests.delete(requestId);
        toExtension({ type: 'connect_cancel', requestId });
      }
      for (const [id, p] of pending) {
        if (p.client !== client) continue;
        pending.delete(id);
        // Nobody is waiting for the answer any more, so the extension must not carry on.
        toExtension({ type: 'cancel', id });
      }
      const sid = client.sessionId;
      if (sid && ![...clients].some((c) => c.sessionId === sid)) toExtension({ type: 'session_closed', sessionId: sid });
      log(`client closed session=${sid}`);
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => resolve());
  });
  chmodSync(socketPath, 0o600);
  log(`listening on ${socketPath}`);

  const close = async () => {
    // No agent may outlive the browser that was showing it.
    stopChats();
    for (const c of clients) c.socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    try {
      unlinkSync(socketPath);
    } catch {}
  };

  // Chrome closes stdin when the extension disconnects or the browser exits.
  opts.input.on('end', () => {
    log('stdin closed, exiting');
    void close();
  });

  return { socketPath, server, close };
}
