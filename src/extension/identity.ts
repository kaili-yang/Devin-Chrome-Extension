/** A stable name for this browser profile, so that several connected browsers can be told apart. */

export interface Identity {
  deviceId: string;
  name: string;
}

const KEY = 'identity';

export function browserName(): string {
  const brands = (navigator as Navigator & { userAgentData?: { brands: Array<{ brand: string; version: string }> } }).userAgentData?.brands ?? [];
  const b = brands.find((x) => !/Not.?A.?Brand|Chromium/i.test(x.brand)) ?? brands.find((x) => x.brand === 'Chromium');
  return b ? `${b.brand} ${b.version}` : 'Chromium';
}

let created: Promise<Identity> | null = null;

export function getIdentity(): Promise<Identity> {
  created ??= (async () => {
    const data = await chrome.storage.local.get(KEY);
    const stored = data[KEY] as Identity | undefined;
    if (stored) return stored;
    const identity = { deviceId: crypto.randomUUID(), name: `${browserName()} (${crypto.randomUUID().slice(0, 4)})` };
    await chrome.storage.local.set({ [KEY]: identity });
    return identity;
  })();
  return created;
}

export async function renameBrowser(name: string): Promise<Identity> {
  const identity = { ...(await getIdentity()), name: name.trim().slice(0, 60) || (await getIdentity()).name };
  await chrome.storage.local.set({ [KEY]: identity });
  created = Promise.resolve(identity);
  return identity;
}
