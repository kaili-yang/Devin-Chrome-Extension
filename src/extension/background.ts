import { NATIVE_HOST_NAME, PROTOCOL_VERSION, type ExtensionToHost, type HostToExtension } from '../shared/protocol.js';
import { knownSessions, sessionTabs } from './sessions.js';
import { getSettings, saveSettings, type Settings } from './settings.js';
import { cdp, dispatch } from './tools.js';

interface BridgeState {
  connected: boolean;
  lastError: string | null;
  activeSessions: Map<string, string>;
}

const state: BridgeState = { connected: false, lastError: null, activeSessions: new Map() };
let port: chrome.runtime.Port | null = null;
let retryDelay = 1000;
let retryTimer: ReturnType<typeof setTimeout> | null = null;

function browserName(): string {
  const brands = (navigator as Navigator & { userAgentData?: { brands: Array<{ brand: string; version: string }> } }).userAgentData?.brands ?? [];
  const b = brands.find((x) => !/Not.?A.?Brand|Chromium/i.test(x.brand)) ?? brands.find((x) => x.brand === 'Chromium');
  return b ? `${b.brand} ${b.version}` : 'Chromium';
}

function updateBadge() {
  const paused = pausedCache;
  const text = !state.connected ? '!' : paused ? 'II' : state.activeSessions.size ? String(state.activeSessions.size) : '';
  void chrome.action.setBadgeText({ text });
  void chrome.action.setBadgeBackgroundColor({ color: !state.connected ? '#d93025' : paused ? '#f29900' : '#1a73e8' });
  void chrome.action.setTitle({
    title: !state.connected ? 'Devin for Chrome — not connected' : paused ? 'Devin for Chrome — paused' : `Devin for Chrome — ${state.activeSessions.size} Devin session(s)`,
  });
}

let pausedCache = false;
void getSettings().then((s) => {
  pausedCache = s.paused;
  updateBadge();
});

function post(msg: ExtensionToHost) {
  port?.postMessage(msg);
}

function scheduleReconnect() {
  if (retryTimer) return;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    connect();
  }, retryDelay);
  retryDelay = Math.min(retryDelay * 2, 30_000);
}

async function onHostMessage(msg: HostToExtension) {
  switch (msg.type) {
    case 'call': {
      const result = await dispatch(msg.tool, msg.args, { sessionId: msg.sessionId });
      post({ type: 'result', id: msg.id, result });
      break;
    }
    case 'session_opened':
      state.activeSessions.set(msg.sessionId, msg.client);
      updateBadge();
      break;
    case 'session_closed':
      state.activeSessions.delete(msg.sessionId);
      updateBadge();
      // Drop the debugger (and its banner) but leave the tabs open for the user.
      for (const t of await sessionTabs(msg.sessionId)) if (t.id !== undefined) await cdp.detach(t.id);
      break;
    case 'pong':
      break;
  }
}

function connect() {
  if (port) return;
  try {
    port = chrome.runtime.connectNative(NATIVE_HOST_NAME);
  } catch (err) {
    state.lastError = (err as Error).message;
    scheduleReconnect();
    return;
  }
  // A native port keeps the service worker alive, so the connection survives idle periods.
  state.connected = true;
  state.lastError = null;
  port.onMessage.addListener((m) => void onHostMessage(m as HostToExtension));
  port.onDisconnect.addListener(() => {
    state.lastError = chrome.runtime.lastError?.message ?? 'disconnected';
    state.connected = false;
    state.activeSessions.clear();
    port = null;
    updateBadge();
    scheduleReconnect();
  });
  post({ type: 'hello', protocol: PROTOCOL_VERSION, extension: { version: chrome.runtime.getManifest().version, browser: browserName() } });
  // Only treat the connection as healthy once it survives a moment (a missing host fails immediately).
  setTimeout(() => {
    if (port) retryDelay = 1000;
  }, 2000);
  updateBadge();
}

export type PopupRequest =
  | { type: 'status' }
  | { type: 'reconnect' }
  | { type: 'settings'; patch: Partial<Settings> };

export interface PopupStatus {
  connected: boolean;
  lastError: string | null;
  sessions: Array<{ sessionId: string; client: string; tabs: number }>;
  settings: Settings;
  extensionId: string;
}

async function status(): Promise<PopupStatus> {
  const groups = await knownSessions();
  const sessions = await Promise.all(
    [...state.activeSessions].map(async ([sessionId, client]) => ({
      sessionId,
      client,
      tabs: groups[sessionId] !== undefined ? (await sessionTabs(sessionId)).length : 0,
    })),
  );
  return { connected: state.connected, lastError: state.lastError, sessions, settings: await getSettings(), extensionId: chrome.runtime.id };
}

chrome.runtime.onMessage.addListener((req: PopupRequest, _sender, sendResponse) => {
  void (async () => {
    if (req.type === 'reconnect') {
      retryDelay = 1000;
      port?.disconnect();
      port = null;
      connect();
      await new Promise((r) => setTimeout(r, 300));
    } else if (req.type === 'settings') {
      const s = await saveSettings(req.patch);
      pausedCache = s.paused;
      updateBadge();
    }
    sendResponse(await status());
  })();
  return true;
});

chrome.runtime.onStartup.addListener(connect);
chrome.runtime.onInstalled.addListener(connect);
// Safety net in case the worker was restarted without a connection.
chrome.alarms.create('keepalive', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((a) => {
  if (a.name === 'keepalive' && !port) connect();
});
connect();
