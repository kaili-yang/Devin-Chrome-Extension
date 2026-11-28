import type { PopupRequest, PopupStatus } from './background.js';
import { hasConsent, normalizeHost } from './settings.js';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

function send(req: PopupRequest): Promise<PopupStatus> {
  return chrome.runtime.sendMessage(req);
}

function render(s: PopupStatus) {
  const status = $('status');
  const consented = hasConsent(s.settings);
  $('consent').hidden = consented;
  $('chat').hidden = !consented;
  if (!consented) {
    status.className = 'status paused';
    status.textContent = 'Off: review how your data is used, then accept to turn Devin Chrome Extension on.';
  } else if (!s.connected) {
    status.className = 'status bad';
    status.innerHTML = '';
    status.append('Not connected to the native host. ');
    const hint = document.createElement('div');
    hint.className = 'muted';
    hint.textContent = `${s.lastError ?? ''} — in the project folder run: node dist/host/cli.js install --extension-id ${s.extensionId}`;
    status.append(hint);
  } else if (s.settings.paused) {
    status.className = 'status paused';
    status.textContent = 'Paused: all Devin browser actions are refused.';
  } else {
    status.className = 'status ok';
    status.textContent = s.sessions.length ? `Connected · ${s.sessions.length} Devin session(s)` : 'Connected · waiting for a Devin session';
  }
  const list = $('sessions');
  list.innerHTML = '';
  if (s.sessions.length) {
    const ul = document.createElement('ul');
    for (const x of s.sessions) {
      const li = document.createElement('li');
      li.textContent = `${x.client} · ${x.sessionId.slice(0, 8)} · ${x.tabs} tab(s)`;
      ul.append(li);
    }
    list.append(ul);
  }
  // Do not overwrite a list the user is editing.
  for (const [id, hosts] of [['blocked', s.settings.blockedHosts], ['allowed', s.settings.allowedHosts]] as const) {
    const box = $<HTMLTextAreaElement>(id);
    if (!dirty.has(id)) box.value = hosts.join('\n');
  }
  $<HTMLInputElement>('ask-sites').checked = s.settings.siteAccess === 'ask';
  $<HTMLInputElement>('allow-js').checked = s.settings.allowJavaScript;
  $('pause').textContent = s.settings.paused ? 'Resume Devin' : 'Pause Devin';
  current = s;
}

let current: PopupStatus | null = null;
/** Lists with unsaved edits: the status poll must leave them alone, even after they lose focus. */
const dirty = new Set<string>();
for (const id of ['blocked', 'allowed']) $(id).addEventListener('input', () => dirty.add(id));

function hostList(id: string): string[] {
  const box = $<HTMLTextAreaElement>(id);
  const hosts = box.value.split('\n').map(normalizeHost).filter((h): h is string => h !== null);
  box.value = hosts.join('\n');
  return hosts;
}

// sidePanel.open must run inside the click itself, so the window id is looked up beforehand.
let windowId: number | undefined;
void chrome.windows.getCurrent().then((w) => (windowId = w.id));
$('chat').addEventListener('click', () => {
  if (windowId !== undefined) void chrome.sidePanel.open({ windowId }).then(() => window.close());
});
$('consent').addEventListener('click', () => void chrome.tabs.create({ url: chrome.runtime.getURL('onboarding.html') }));
$('ask-sites').addEventListener('change', async () => {
  render(await send({ type: 'settings', patch: { siteAccess: $<HTMLInputElement>('ask-sites').checked ? 'ask' : 'all' } }));
});

$('pause').addEventListener('click', async () => {
  render(await send({ type: 'settings', patch: { paused: !current?.settings.paused } }));
});
$('allow-js').addEventListener('change', async () => {
  render(await send({ type: 'settings', patch: { allowJavaScript: $<HTMLInputElement>('allow-js').checked } }));
});
$('save').addEventListener('click', async () => {
  const patch = { blockedHosts: hostList('blocked'), allowedHosts: hostList('allowed') };
  dirty.clear();
  render(await send({ type: 'settings', patch }));
});
$('reconnect').addEventListener('click', async () => {
  render(await send({ type: 'reconnect' }));
});

void send({ type: 'status' }).then(render);
setInterval(() => void send({ type: 'status' }).then(render), 2000);
