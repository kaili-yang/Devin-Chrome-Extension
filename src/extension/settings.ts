export interface Settings {
  /** When paused every tool call is refused. */
  paused: boolean;
  /** Hostnames Devin may not touch; "example.com" also blocks subdomains. */
  blockedHosts: string[];
  /** javascript_tool can read anything the page can, so it is off until the user turns it on. */
  allowJavaScript: boolean;
  /** "ask" requires approval for each new site (local development servers excepted). */
  siteAccess: 'ask' | 'all';
  /** Hostnames the user chose to always allow (exact match). */
  allowedHosts: string[];
  /** The version of the data-use disclosure the user agreed to; 0 means none. */
  consentVersion: number;
}

const DEFAULTS: Settings = { paused: false, blockedHosts: [], allowJavaScript: false, siteAccess: 'ask', allowedHosts: [], consentVersion: 0 };

/** Raise this whenever what is collected or where it goes changes: everyone is then asked again. */
export const CONSENT_VERSION = 1;

export const hasConsent = (s: Settings): boolean => s.consentVersion >= CONSENT_VERSION;

export async function getSettings(): Promise<Settings> {
  const data = await chrome.storage.local.get('settings');
  return { ...DEFAULTS, ...(data.settings as Partial<Settings> | undefined) };
}

export async function saveSettings(patch: Partial<Settings>): Promise<Settings> {
  const next = { ...(await getSettings()), ...patch };
  await chrome.storage.local.set({ settings: next });
  return next;
}

/**
 * Reduce whatever the user typed ("https://Bank.com/login", "*.bank.com", "bank.com.:443") or a URL's
 * host to one canonical hostname. Returns null when there is no host in it.
 */
export function normalizeHost(raw: string): string | null {
  const s = raw.trim().replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').replace(/^\*\./, '');
  if (!s) return null;
  try {
    // The URL parser strips paths, ports and credentials, lowercases and punycodes.
    return new URL(`http://${s}`).hostname.replace(/\.+$/, '') || null;
  } catch {
    return null;
  }
}

export function isBlocked(url: string | undefined, blockedHosts: string[]): string | null {
  if (!url) return null;
  let host: string;
  try {
    const parsed = new URL(url);
    // blob: and view-source: carry the real origin inside.
    const inner = parsed.protocol === 'blob:' || parsed.protocol === 'view-source:' ? new URL(parsed.pathname) : parsed;
    host = inner.hostname.toLowerCase().replace(/\.+$/, '');
  } catch {
    return null;
  }
  for (const raw of blockedHosts) {
    const b = normalizeHost(raw);
    if (b && (host === b || host.endsWith(`.${b}`))) return b;
  }
  return null;
}
