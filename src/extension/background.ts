import { NATIVE_HOST_NAME, PROTOCOL_VERSION, chunkCollector, type ExtensionToHost, type HostToExtension } from '../shared/protocol.js';
import { createChatRelay } from './chatRelay.js';
import { clearRecording } from './gif.js';
import { browserName, getIdentity, renameBrowser, type Identity } from './identity.js';
import { showIndicator } from './indicator.js';
import { forgetImages } from './media.js';
import { listShortcuts, saveShortcuts, type Shortcut } from './shortcuts.js';
import { cancelRequests, decide, describeRequest, forgetSession, windowClosed, type Decision } from './permissions.js';
import { knownSessions, sessionTabs } from './sessions.js';
import { CONSENT_VERSION, getSettings, hasConsent, saveSettings, type Settings } from './settings.js';
import { cdp, dispatch } from './tools.js';

interface BridgeState {
  connected: boolean;
  lastError: string | null;
  activeSessions: Map<string, string>;
}

const state: BridgeState = { connected: false, lastError: null, activeSessions: new Map() };
let port: chrome.runtime.Port | null = null;
const running = new Map<number, AbortController>();
const collect = chunkCollector();
let retryDelay = 1000;
let retryTimer: ReturnType<typeof setTimeout> | null = null;

const chats = createChatRelay({
  send: (command) => post(command),
  connected: () => state.connected,
});

function updateBadge() {
  const paused = pausedCache;
  const text = !state.connected ? '!' : paused ? 'II' : state.activeSessions.size ? String(state.activeSessions.size) : '';
  void chrome.action.setBadgeText({ text });
  void chrome.action.setBadgeBackgroundColor({ color: !state.connected ? '#d93025' : paused ? '#f29900' : '#1a73e8' });
  void chrome.action.setTitle({
    title: !state.connected ? 'Devin Chrome Extension — not connected' : paused ? 'Devin Chrome Extension — paused' : `Devin Chrome Extension — ${state.activeSessions.size} Devin session(s)`,
  });
}

let pausedCache = false;
void getSettings().then((s) => {
  pausedCache = s.paused;
  void cdp.applyPolicy(s);
  updateBadge();
});

/** switch_browser: request id → the window offering to connect. */
const connectWindows = new Map<number, number>();

async function openConnectWindow(requestId: number) {
  const w = await chrome.windows.create({ url: chrome.runtime.getURL(`connect.html?id=${requestId}`), type: 'popup', width: 380, height: 260, focused: true });
  if (w?.id) connectWindows.set(requestId, w.id);
}

function closeConnectWindow(requestId: number) {
  const windowId = connectWindows.get(requestId);
  connectWindows.delete(requestId);
  if (windowId !== undefined) void chrome.windows.remove(windowId).catch(() => {});
}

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
      const abort = new AbortController();
      running.set(msg.id, abort);
      const result = await dispatch(msg.tool, msg.args, { sessionId: msg.sessionId, signal: abort.signal });
      running.delete(msg.id);
      post({ type: 'result', id: msg.id, result });
      break;
    }
    case 'cancel':
      running.get(msg.id)?.abort();
      break;
    case 'chunk': {
      const whole = collect(msg);
      if (whole) await onHostMessage(whole);
      break;
    }
    case 'session_opened':
      state.activeSessions.set(msg.sessionId, msg.client);
      updateBadge();
      break;
    case 'chat_event':
      chats.onEvent(msg.chatId, msg.event);
      break;
    case 'connect_request':
      await openConnectWindow(msg.requestId);
      break;
    case 'connect_cancel':
      closeConnectWindow(msg.requestId);
      break;
    case 'session_closed':
      clearRecording(msg.sessionId);
      forgetImages(msg.sessionId);
      state.activeSessions.delete(msg.sessionId);
      updateBadge();
      // Drop the debugger (and its banner) but leave the tabs open for the user.
      await forgetSession(msg.sessionId);
      for (const t of await sessionTabs(msg.sessionId)) if (t.id !== undefined) await cdp.detach(t.id);
      break;
    case 'pong':
      break;
  }
}

/** Nothing leaves the browser until the user has accepted the data use notice. */
function connect() {
  void getSettings().then((s) => {
    if (hasConsent(s)) openPort();
  });
}

function openPort() {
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
    for (const call of running.values()) call.abort();
    running.clear();
    port = null;
    // The agents lived in the host that just went away.
    chats.stopAll('The local helper disconnected, which ended the conversation.');
    updateBadge();
    scheduleReconnect();
  });
  const opened = port;
  void getIdentity().then(({ deviceId, name }) => {
    if (port !== opened) return;
    post({ type: 'hello', protocol: PROTOCOL_VERSION, extension: { version: chrome.runtime.getManifest().version, browser: browserName(), deviceId, name } });
  });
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

/** Everything the extension's own pages may ask for. */
export type PageRequest =
  | PopupRequest
  | { type: 'consent'; accept: boolean }
  | { type: 'approval_info'; id: string }
  | { type: 'approval_decision'; id: string; decision: Decision }
  | { type: 'connect_accept'; requestId: number }
  | { type: 'options'; save?: { name: string; shortcuts: Array<{ id?: string; command: string; prompt: string }> } };

export interface Options {
  identity: Identity;
  shortcuts: Shortcut[];
}

export type ApprovalInfo = NonNullable<ReturnType<typeof describeRequest>>;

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

async function changeSettings(patch: Partial<Settings>): Promise<void> {
  const s = await saveSettings(patch);
  pausedCache = s.paused;
  if (s.paused) {
    cancelRequests();
    chats.stopAll('Paused, which ended the conversation.');
  }
  await cdp.applyPolicy(s);
  updateBadge();
}

chrome.runtime.onMessage.addListener((req: PageRequest | { type: 'stop' }, sender, sendResponse) => {
  // The one thing the in-page bar may ask for. It can only make the extension do less.
  if (req.type === 'stop') {
    if (sender.id === chrome.runtime.id) void changeSettings({ paused: true });
    return false;
  }
  // Settings and approvals are for the extension's own pages only, never for scripts running in web pages.
  if (sender.id !== chrome.runtime.id || !sender.url?.startsWith(chrome.runtime.getURL(''))) return false;
  void (async () => {
    if (req.type === 'consent') {
      await changeSettings({ consentVersion: req.accept ? CONSENT_VERSION : 0 });
      if (req.accept) connect();
      else {
        // Withdrawing consent ends all control immediately.
        chats.stopAll('Devin Chrome Extension was turned off.');
        cancelRequests();
        for (const call of running.values()) call.abort();
        await cdp.detachAll();
        port?.disconnect();
        port = null;
        state.connected = false;
        state.activeSessions.clear();
        updateBadge();
      }
      return sendResponse(await status());
    }
    if (req.type === 'approval_info') return sendResponse(describeRequest(req.id));
    if (req.type === 'approval_decision') {
      await decide(req.id, req.decision);
      return sendResponse(null);
    }
    if (req.type === 'connect_accept') {
      if (connectWindows.has(req.requestId)) post({ type: 'connect_accept', requestId: req.requestId });
      closeConnectWindow(req.requestId);
      return sendResponse(null);
    }
    if (req.type === 'options') {
      if (req.save) {
        await saveShortcuts(req.save.shortcuts);
        await renameBrowser(req.save.name);
        // The name is part of the greeting, so reconnect to publish it.
        port?.disconnect();
        port = null;
        connect();
      }
      return sendResponse({ identity: await getIdentity(), shortcuts: await listShortcuts() } satisfies Options);
    }
    if (req.type === 'reconnect') {
      retryDelay = 1000;
      port?.disconnect();
      port = null;
      connect();
      await new Promise((r) => setTimeout(r, 300));
    } else if (req.type === 'settings') {
      await changeSettings(req.patch);
    }
    sendResponse(await status());
  })();
  return true;
});

chrome.runtime.onConnect.addListener((panel) => {
  // Only the extension's own side panel page may drive an agent; content scripts always carry a web page's URL.
  if (panel.name !== 'sidepanel' || panel.sender?.id !== chrome.runtime.id || !panel.sender.url?.startsWith(chrome.runtime.getURL('sidepanel.html'))) {
    panel.disconnect();
    return;
  }
  chats.attach(panel);
});

chrome.windows.onRemoved.addListener(windowClosed);

// A new document has no indicator yet.
chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (info.status === 'complete' && cdp.isAttached(tabId)) void showIndicator(tabId);
});

// A tab dragged out of a Devin group is the user's again: let go of it.
chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (info.groupId === undefined || !cdp.isAttached(tabId)) return;
  void knownSessions().then((groups) => {
    if (!Object.values(groups).includes(info.groupId!)) void cdp.detach(tabId);
  });
});

chrome.runtime.onStartup.addListener(connect);
chrome.runtime.onInstalled.addListener(() => {
  void getSettings().then((s) => {
    if (hasConsent(s)) connect();
    else void chrome.tabs.create({ url: chrome.runtime.getURL('onboarding.html') });
  });
});
// Safety net in case the worker was restarted without a connection.
chrome.alarms.create('keepalive', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((a) => {
  if (a.name === 'keepalive' && !port) connect();
});
connect();
