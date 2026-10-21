import type { PopupRequest, PopupStatus } from './background.js';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

function send(req: PopupRequest): Promise<PopupStatus> {
  return chrome.runtime.sendMessage(req);
}

function render(s: PopupStatus) {
  const status = $('status');
  if (!s.connected) {
    status.className = 'status bad';
    status.innerHTML = '';
    status.append('Not connected to the native host. ');
    const hint = document.createElement('div');
    hint.className = 'muted';
    hint.textContent = `${s.lastError ?? ''} — run "devin-chrome install" and make sure the extension id is ${s.extensionId}.`;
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
  const blocked = $<HTMLTextAreaElement>('blocked');
  if (document.activeElement !== blocked) blocked.value = s.settings.blockedHosts.join('\n');
  $('pause').textContent = s.settings.paused ? 'Resume Devin' : 'Pause Devin';
  current = s;
}

let current: PopupStatus | null = null;

$('pause').addEventListener('click', async () => {
  render(await send({ type: 'settings', patch: { paused: !current?.settings.paused } }));
});
$('save').addEventListener('click', async () => {
  const blockedHosts = $<HTMLTextAreaElement>('blocked').value.split('\n').map((l) => l.trim()).filter(Boolean);
  render(await send({ type: 'settings', patch: { blockedHosts } }));
});
$('reconnect').addEventListener('click', async () => {
  render(await send({ type: 'reconnect' }));
});

void send({ type: 'status' }).then(render);
setInterval(() => void send({ type: 'status' }).then(render), 2000);
