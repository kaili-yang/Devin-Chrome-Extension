export interface Settings {
  /** When paused every tool call is refused. */
  paused: boolean;
  /** Hostnames Devin may not touch; "example.com" also blocks subdomains. */
  blockedHosts: string[];
}

const DEFAULTS: Settings = { paused: false, blockedHosts: [] };

export async function getSettings(): Promise<Settings> {
  const data = await chrome.storage.local.get('settings');
  return { ...DEFAULTS, ...(data.settings as Partial<Settings> | undefined) };
}

export async function saveSettings(patch: Partial<Settings>): Promise<Settings> {
  const next = { ...(await getSettings()), ...patch };
  await chrome.storage.local.set({ settings: next });
  return next;
}

export function isBlocked(url: string | undefined, blockedHosts: string[]): string | null {
  if (!url) return null;
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
  for (const raw of blockedHosts) {
    const b = raw.trim().toLowerCase().replace(/^\*\./, '');
    if (b && (host === b || host.endsWith(`.${b}`))) return b;
  }
  return null;
}
