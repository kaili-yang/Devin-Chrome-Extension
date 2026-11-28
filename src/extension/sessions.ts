/**
 * Every Devin session gets its own Chrome tab group; tools refuse tabs outside it. This is the
 * isolation boundary that keeps the agent out of the user's other tabs. Users can grant access to
 * an existing tab by dragging it into the group.
 */

import { ToolError } from './errors.js';

const STORAGE_KEY = 'sessionGroups';
const GROUP_TITLE = 'Devin Chrome Extension';

export { ToolError };

type GroupMap = Record<string, number>;

async function loadMap(): Promise<GroupMap> {
  const data = await chrome.storage.session.get(STORAGE_KEY);
  return (data[STORAGE_KEY] as GroupMap | undefined) ?? {};
}

async function saveMap(map: GroupMap): Promise<void> {
  await chrome.storage.session.set({ [STORAGE_KEY]: map });
}

async function groupExists(groupId: number): Promise<boolean> {
  try {
    await chrome.tabGroups.get(groupId);
    return true;
  } catch {
    return false;
  }
}

export async function getGroup(sessionId: string): Promise<number | null> {
  const map = await loadMap();
  const id = map[sessionId];
  if (id === undefined) return null;
  if (await groupExists(id)) return id;
  delete map[sessionId];
  await saveMap(map);
  return null;
}

export async function groupTabs(groupId: number): Promise<chrome.tabs.Tab[]> {
  return chrome.tabs.query({ groupId });
}

export async function sessionTabs(sessionId: string): Promise<chrome.tabs.Tab[]> {
  const g = await getGroup(sessionId);
  return g === null ? [] : groupTabs(g);
}

async function setGroup(sessionId: string, groupId: number): Promise<void> {
  const map = await loadMap();
  map[sessionId] = groupId;
  await saveMap(map);
}

/** Move a tab the user chose into the session's group, creating the group around it if there is none. */
export async function adoptTab(sessionId: string, tab: chrome.tabs.Tab): Promise<void> {
  const existing = await getGroup(sessionId);
  if (existing !== null) {
    await chrome.tabs.group({ tabIds: [tab.id!], groupId: existing });
    return;
  }
  const groupId = await chrome.tabs.group({ tabIds: [tab.id!], createProperties: { windowId: tab.windowId } });
  await chrome.tabGroups.update(groupId, { title: GROUP_TITLE, color: 'blue', collapsed: false });
  await setGroup(sessionId, groupId);
}

/** Open a new window holding a fresh tab group for this session. */
export async function createGroup(sessionId: string, url = 'about:blank'): Promise<chrome.tabs.Tab> {
  const win = await chrome.windows.create({ url, focused: true, type: 'normal' });
  const tab = win?.tabs?.[0];
  if (!tab?.id || !win?.id) throw new ToolError('Failed to open a browser window.');
  const groupId = await chrome.tabs.group({ tabIds: [tab.id], createProperties: { windowId: win.id } });
  await chrome.tabGroups.update(groupId, { title: GROUP_TITLE, color: 'blue', collapsed: false });
  await setGroup(sessionId, groupId);
  return tab;
}

export async function addTab(sessionId: string, url = 'about:blank'): Promise<chrome.tabs.Tab> {
  const groupId = await getGroup(sessionId);
  if (groupId === null) return createGroup(sessionId, url);
  const [first] = await groupTabs(groupId);
  const tab = await chrome.tabs.create({ url, active: true, ...(first ? { windowId: first.windowId } : {}) });
  await chrome.tabs.group({ tabIds: [tab.id!], groupId });
  return tab;
}

/**
 * Resolve the tab a tool should act on. An explicit tabId must belong to the session's group;
 * otherwise the group's active tab is used (creating a group when `create` is set).
 */
export async function resolveTab(sessionId: string, tabId: number | undefined, create = false): Promise<chrome.tabs.Tab> {
  const groupId = await getGroup(sessionId);
  if (tabId !== undefined) {
    let tab: chrome.tabs.Tab;
    try {
      tab = await chrome.tabs.get(tabId);
    } catch {
      throw new ToolError(`Tab ${tabId} does not exist. Call tabs_context to list this session's tabs.`);
    }
    if (groupId === null || tab.groupId !== groupId) {
      throw new ToolError(`Tab ${tabId} is not in this Devin session's tab group. Call tabs_context to list the tabs you can use.`);
    }
    return tab;
  }
  if (groupId !== null) {
    const tabs = await groupTabs(groupId);
    const tab = tabs.find((t) => t.active) ?? tabs[tabs.length - 1];
    if (tab) return tab;
  }
  if (create) return createGroup(sessionId);
  throw new ToolError('This session has no browser tabs yet. Call tabs_context with createIfEmpty: true, or navigate to a URL.');
}

export function describeTab(t: chrome.tabs.Tab): string {
  return `tabId ${t.id}: ${JSON.stringify(t.title ?? '')} — ${t.url ?? t.pendingUrl ?? ''}${t.active ? ' (active)' : ''}`;
}

export async function knownSessions(): Promise<GroupMap> {
  return loadMap();
}
