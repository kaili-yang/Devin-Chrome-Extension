/** Finding the connected browsers without opening a session in any of them. */

import { connect, type Socket } from 'node:net';
import type { ClientToHost, ExtensionInfo, HostToClient } from '../shared/protocol.js';
import { encodeFrame, onFrames } from './framing.js';

export interface FoundBrowser extends ExtensionInfo {
  socketPath: string;
}

/** Send one message to a native host and resolve with the first reply of the wanted type. */
function ask<T extends HostToClient['type']>(path: string, message: ClientToHost, reply: T, timeoutMs: number, sockets?: Set<Socket>) {
  return new Promise<Extract<HostToClient, { type: T }> | null>((resolve) => {
    const socket = connect(path);
    sockets?.add(socket);
    const done = (value: Extract<HostToClient, { type: T }> | null) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(value);
    };
    const timer = setTimeout(() => done(null), timeoutMs);
    socket.on('error', () => done(null));
    socket.on('close', () => done(null));
    onFrames(socket, (raw) => {
      const m = raw as HostToClient;
      if (m.type === reply) done(m as Extract<HostToClient, { type: T }>);
    });
    socket.write(encodeFrame(message));
  });
}

/** One entry per browser profile, newest first. `paths` must already be ordered newest first. */
export async function listBrowsers(paths: string[], timeoutMs = 2000): Promise<FoundBrowser[]> {
  const replies = await Promise.all(paths.map(async (socketPath) => ({ socketPath, r: await ask(socketPath, { type: 'status' }, 'status', timeoutMs) })));
  const found = new Map<string, FoundBrowser>();
  for (const { socketPath, r } of replies) {
    if (r?.extension && !found.has(r.extension.deviceId)) found.set(r.extension.deviceId, { ...r.extension, socketPath });
  }
  return [...found.values()];
}

/** Resolve with the browser whose user clicks Connect first, or null. */
export async function waitForConnect(browsers: FoundBrowser[], timeoutMs: number): Promise<FoundBrowser | null> {
  const sockets = new Set<Socket>();
  const first = await new Promise<FoundBrowser | null>((resolve) => {
    let open = browsers.length;
    if (!open) resolve(null);
    for (const b of browsers) {
      void ask(b.socketPath, { type: 'connect_request' }, 'connect_accepted', timeoutMs, sockets).then((r) => {
        if (r) resolve(b);
        else if (--open === 0) resolve(null);
      });
    }
  });
  // Closing the other connections takes their Connect windows away.
  for (const s of sockets) s.destroy();
  return first;
}
