/** chrome.debugger (CDP 1.3) wrapper: attach on demand, capture console/network, auto-answer dialogs. */

export interface ConsoleEntry {
  level: string;
  text: string;
  time: number;
  source?: string;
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
}

const BUFFER_LIMIT = 500;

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

  constructor() {
    chrome.debugger.onEvent.addListener((source, method, params) => {
      if (source.tabId !== undefined) this.onEvent(source.tabId, method, params as Record<string, any>);
    });
    chrome.debugger.onDetach.addListener((source) => {
      if (source.tabId !== undefined) this.attached.delete(source.tabId);
    });
    chrome.tabs.onRemoved.addListener((tabId) => {
      this.attached.delete(tabId);
      this.console.delete(tabId);
      this.network.delete(tabId);
    });
  }

  isAttached(tabId: number): boolean {
    return this.attached.has(tabId);
  }

  ensure(tabId: number): Promise<void> {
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
    await Promise.all([
      this.raw(tabId, 'Runtime.enable'),
      this.raw(tabId, 'Log.enable'),
      this.raw(tabId, 'Page.enable'),
      this.raw(tabId, 'Network.enable', { maxPostDataSize: 0 }),
    ]);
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
    if (!this.attached.has(tabId)) return;
    this.attached.delete(tabId);
    await chrome.debugger.detach({ tabId }).catch(() => {});
  }

  private pushConsole(tabId: number, entry: ConsoleEntry) {
    const buf = this.console.get(tabId) ?? [];
    buf.push(entry);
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
      case 'Page.javascriptDialogOpening':
        // An open alert/confirm would freeze the page and every later CDP call; accept it and log it instead.
        this.pushConsole(tabId, { level: 'info', text: `[${p.type} dialog auto-accepted] ${p.message}`, time: Date.now() });
        void this.raw(tabId, 'Page.handleJavaScriptDialog', { accept: true, promptText: p.defaultPrompt ?? '' }).catch(() => {});
        break;
      case 'Network.requestWillBeSent': {
        const net = this.network.get(tabId) ?? new Map<string, NetworkEntry>();
        net.set(p.requestId, { id: p.requestId, method: p.request.method, url: p.request.url, type: p.type, time: Date.now() });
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
