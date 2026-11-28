/** chrome.debugger (CDP 1.3) wrapper: attach on demand, capture console/network, close dialogs, enforce blocked sites. */

import { redactText, redactUrl } from './redact.js';
import { isBlocked, normalizeHost, type Settings } from './settings.js';

export interface ConsoleEntry {
  level: string;
  text: string;
  time: number;
  source?: string;
  /** Hostname of the page that was in the tab when this was logged. */
  host: string;
}

export interface NetworkEntry {
  id: string;
  method: string;
  url: string;
  type?: string;
  status?: number;
  mimeType?: string;
  error?: string;
  time: number;
  host: string;
}

const BUFFER_LIMIT = 500;

export function hostOf(url: string | undefined): string {
  try {
    return new URL(url ?? '').hostname.replace(/\.+$/, '');
  } catch {
    return '';
  }
}

interface RemoteObject {
  type: string;
  subtype?: string;
  value?: unknown;
  description?: string;
  unserializableValue?: string;
}

function formatRemote(o: RemoteObject): string {
  if (o.type === 'string') return String(o.value);
  if ('value' in o && o.value !== undefined) return typeof o.value === 'object' ? JSON.stringify(o.value) : String(o.value);
  return o.unserializableValue ?? o.description ?? o.type;
}

export class CdpManager {
  private attached = new Map<number, Promise<void>>();
  readonly console = new Map<number, ConsoleEntry[]>();
  readonly network = new Map<number, Map<string, NetworkEntry>>();
  private pages = new Map<number, { frameId: string; host: string }>();
  /** Things that happened on their own (dialogs, blocked requests) and that the agent must hear about. */
  private notices = new Map<number, string[]>();
  /** Called when the debugger arrives on or leaves a tab. */
  onAttachChange: (tabId: number, attached: boolean) => void = () => {};
  private policy: Pick<Settings, 'paused' | 'blockedHosts'> = { paused: false, blockedHosts: [] };

  constructor() {
    chrome.debugger.onEvent.addListener((source, method, params) => {
      if (source.tabId !== undefined) this.onEvent(source.tabId, method, params as Record<string, any>);
    });
    chrome.debugger.onDetach.addListener((source) => {
      if (source.tabId === undefined) return;
      this.attached.delete(source.tabId);
      this.onAttachChange(source.tabId, false);
    });
    chrome.tabs.onRemoved.addListener((tabId) => {
      this.attached.delete(tabId);
      this.console.delete(tabId);
      this.network.delete(tabId);
      this.pages.delete(tabId);
      this.notices.delete(tabId);
    });
  }

  /** Apply the user's settings. Pausing detaches everywhere, so the user gets their dialogs back. */
  async applyPolicy(settings: Pick<Settings, 'paused' | 'blockedHosts'>): Promise<void> {
    const hostsChanged = settings.blockedHosts.join('\n') !== this.policy.blockedHosts.join('\n');
    this.policy = { paused: settings.paused, blockedHosts: [...settings.blockedHosts] };
    if (settings.paused) await this.detachAll();
    else if (hostsChanged) await Promise.all([...this.attached.keys()].map((id) => this.interceptBlocked(id).catch(() => {})));
  }

  async detachAll(): Promise<void> {
    await Promise.all([...this.attached.keys()].map((id) => this.detach(id)));
  }

  takeNotices(tabId: number): string[] {
    const n = this.notices.get(tabId) ?? [];
    this.notices.delete(tabId);
    return n;
  }

  private notify(tabId: number, text: string) {
    const list = this.notices.get(tabId) ?? [];
    if (!list.includes(text)) list.push(text);
    this.notices.set(tabId, list.slice(-10));
  }

  /**
   * Pause requests that mention a blocked host so redirects, page scripts and iframes cannot reach it.
   * The patterns are deliberately loose; onEvent makes the real decision with isBlocked.
   */
  private async interceptBlocked(tabId: number): Promise<void> {
    const patterns = this.policy.blockedHosts
      .map(normalizeHost)
      .filter((h): h is string => h !== null)
      .map((h) => ({ urlPattern: `*${h}*` }));
    if (patterns.length) await this.raw(tabId, 'Fetch.enable', { patterns });
    else await this.raw(tabId, 'Fetch.disable');
  }

  isAttached(tabId: number): boolean {
    return this.attached.has(tabId);
  }

  ensure(tabId: number): Promise<void> {
    if (this.policy.paused) return Promise.reject(new Error('The user has paused Devin Chrome Extension.'));
    let p = this.attached.get(tabId);
    if (!p) {
      p = this.attach(tabId);
      this.attached.set(tabId, p);
      p.catch(() => this.attached.delete(tabId));
    }
    return p;
  }

  private async attach(tabId: number): Promise<void> {
    try {
      await chrome.debugger.attach({ tabId }, '1.3');
    } catch (err) {
      const msg = (err as Error).message;
      if (/already attached/i.test(msg)) {
        throw new Error('Another debugger (probably DevTools) is attached to this tab. Close DevTools for this tab and retry.');
      }
      if (/chrome:\/\/|chrome-extension:\/\/|Cannot access|Cannot attach/i.test(msg)) {
        throw new Error(`This page cannot be controlled (${msg}). Navigate to a regular http(s) page first.`);
      }
      throw err;
    }
    // Runtime.enable replays every console message the page has logged so far, so start from empty.
    this.console.set(tabId, []);
    if (!this.network.has(tabId)) this.network.set(tabId, new Map());
    // Know which page is in the tab before any log arrives, so that every entry can be attributed to a domain.
    await this.raw(tabId, 'Page.enable');
    const tree = await this.raw<{ frameTree?: { frame: { id: string; url: string } } }>(tabId, 'Page.getFrameTree').catch(() => undefined);
    this.enterPage(tabId, tree?.frameTree?.frame.id ?? '', hostOf(tree?.frameTree?.frame.url));
    await Promise.all([
      this.raw(tabId, 'Runtime.enable'),
      this.raw(tabId, 'Log.enable'),
      this.raw(tabId, 'Network.enable', { maxPostDataSize: 0 }),
    ]);
    if (this.policy.blockedHosts.length) await this.interceptBlocked(tabId);
    // Controlled tabs are often hidden (minimized, covered, behind another tab or on another desktop). Chrome then
    // holds each mouse event for about 5 s; focus emulation makes the page behave as if it were in front.
    await this.raw(tabId, 'Emulation.setFocusEmulationEnabled', { enabled: true });
    this.onAttachChange(tabId, true);
  }

  private async raw<T = any>(tabId: number, method: string, params?: object): Promise<T> {
    return (await chrome.debugger.sendCommand({ tabId }, method, params as { [key: string]: unknown } | undefined)) as T;
  }

  async send<T = any>(tabId: number, method: string, params?: object): Promise<T> {
    await this.ensure(tabId);
    try {
      return await this.raw<T>(tabId, method, params);
    } catch (err) {
      // The user may have dismissed the debugging banner; reattach once.
      if (/not attached|Detached/i.test((err as Error).message)) {
        this.attached.delete(tabId);
        await this.ensure(tabId);
        return this.raw<T>(tabId, method, params);
      }
      throw err;
    }
  }

  async detach(tabId: number): Promise<void> {
    const pending = this.attached.get(tabId);
    if (!pending) return;
    this.attached.delete(tabId);
    // Detaching while the attach is still in flight would leave the debugger on the tab.
    await pending.catch(() => {});
    await chrome.debugger.detach({ tabId }).catch(() => {});
    // chrome.debugger.onDetach does not fire for our own detach calls.
    this.onAttachChange(tabId, false);
  }

  /** The tab now shows `host`: logs from other domains are dropped so they cannot be read through this page. */
  private enterPage(tabId: number, frameId: string, host: string) {
    this.pages.set(tabId, { frameId, host });
    const logs = this.console.get(tabId);
    if (logs) this.console.set(tabId, logs.filter((e) => e.host === host));
    const net = this.network.get(tabId);
    if (net) this.network.set(tabId, new Map([...net].filter(([, e]) => e.host === host)));
  }

  /** Logs that belong to `url`'s domain. */
  consoleFor(tabId: number, url: string | undefined): ConsoleEntry[] {
    return (this.console.get(tabId) ?? []).filter((e) => e.host === hostOf(url));
  }

  networkFor(tabId: number, url: string | undefined): NetworkEntry[] {
    return [...(this.network.get(tabId)?.values() ?? [])].filter((e) => e.host === hostOf(url));
  }

  private pushConsole(tabId: number, entry: Omit<ConsoleEntry, 'host'>) {
    const buf = this.console.get(tabId) ?? [];
    buf.push({
      ...entry,
      text: redactText(entry.text),
      source: entry.source ? redactUrl(entry.source) : undefined,
      host: this.pages.get(tabId)?.host ?? '',
    });
    if (buf.length > BUFFER_LIMIT) buf.splice(0, buf.length - BUFFER_LIMIT);
    this.console.set(tabId, buf);
  }

  private onEvent(tabId: number, method: string, p: Record<string, any>) {
    switch (method) {
      case 'Runtime.consoleAPICalled': {
        const frame = p.stackTrace?.callFrames?.[0];
        this.pushConsole(tabId, {
          level: p.type === 'warning' ? 'warn' : p.type,
          text: (p.args as RemoteObject[]).map(formatRemote).join(' '),
          time: Date.now(),
          source: frame ? `${frame.url}:${frame.lineNumber + 1}` : undefined,
        });
        break;
      }
      case 'Runtime.exceptionThrown': {
        const d = p.exceptionDetails;
        this.pushConsole(tabId, {
          level: 'error',
          text: d.exception?.description ?? d.text,
          time: Date.now(),
          source: d.url ? `${d.url}:${d.lineNumber + 1}` : undefined,
        });
        break;
      }
      case 'Log.entryAdded':
        this.pushConsole(tabId, { level: p.entry.level === 'warning' ? 'warn' : p.entry.level, text: p.entry.text, time: Date.now(), source: p.entry.url });
        break;
      case 'Page.javascriptDialogOpening': {
        // An open dialog freezes the page and every later CDP call, so it must be closed. Only an alert is
        // accepted: OK on confirm/prompt/beforeunload could delete, buy or discard something.
        const accept = p.type === 'alert';
        const text = `${p.type} dialog ${accept ? 'closed' : 'automatically CANCELLED'}${p.message ? `: ${p.message}` : ''}`;
        this.pushConsole(tabId, { level: 'info', text: `[${text}]`, time: Date.now() });
        this.notify(
          tabId,
          accept ? text : `${text} — nothing was confirmed. If it should be, ask the user to pause Devin Chrome Extension in the popup and do this step themselves.`,
        );
        void this.raw(tabId, 'Page.handleJavaScriptDialog', { accept }).catch(() => {});
        break;
      }
      case 'Fetch.requestPaused': {
        const hit = isBlocked(p.request.url, this.policy.blockedHosts);
        if (hit) this.notify(tabId, `A request to ${hit} was stopped because the user blocked that site.`);
        void this.raw(tabId, hit ? 'Fetch.failRequest' : 'Fetch.continueRequest', {
          requestId: p.requestId,
          ...(hit ? { errorReason: 'BlockedByClient' } : {}),
        }).catch(() => {});
        break;
      }
      case 'Page.frameNavigated':
        if (!p.frame.parentId) this.enterPage(tabId, p.frame.id, hostOf(p.frame.url));
        break;
      case 'Network.requestWillBeSent': {
        const net = this.network.get(tabId) ?? new Map<string, NetworkEntry>();
        const page = this.pages.get(tabId);
        // The request that loads the next page belongs to that page, not to the one still showing.
        const isPageLoad = p.type === 'Document' && p.frameId === page?.frameId;
        net.set(p.requestId, {
          id: p.requestId,
          method: p.request.method,
          url: redactUrl(p.request.url),
          type: p.type,
          time: Date.now(),
          host: isPageLoad ? hostOf(p.request.url) : (page?.host ?? ''),
        });
        if (net.size > BUFFER_LIMIT) net.delete(net.keys().next().value!);
        this.network.set(tabId, net);
        break;
      }
      case 'Network.responseReceived': {
        const e = this.network.get(tabId)?.get(p.requestId);
        if (e) {
          e.status = p.response.status;
          e.mimeType = p.response.mimeType;
        }
        break;
      }
      case 'Network.loadingFailed': {
        const e = this.network.get(tabId)?.get(p.requestId);
        if (e) e.error = p.canceled ? 'canceled' : p.errorText;
        break;
      }
    }
  }
}
