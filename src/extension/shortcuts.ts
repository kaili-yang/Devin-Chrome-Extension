/** Instructions the user saved in the options page, which the agent can list and run. */

export interface Shortcut {
  id: string;
  command: string;
  prompt: string;
}

const KEY = 'shortcuts';

export async function listShortcuts(): Promise<Shortcut[]> {
  const data = await chrome.storage.local.get(KEY);
  return (data[KEY] as Shortcut[] | undefined) ?? [];
}

export async function saveShortcuts(shortcuts: Array<{ id?: string; command: string; prompt: string }>): Promise<Shortcut[]> {
  const seen = new Set<string>();
  const clean: Shortcut[] = [];
  for (const s of shortcuts) {
    const command = s.command.trim().replace(/^\/+/, '');
    const prompt = s.prompt.trim();
    if (!command || !prompt || seen.has(command)) continue;
    seen.add(command);
    clean.push({ id: s.id ?? crypto.randomUUID(), command, prompt });
  }
  await chrome.storage.local.set({ [KEY]: clean });
  return clean;
}
