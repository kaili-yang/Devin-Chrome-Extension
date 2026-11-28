import type { PanelMessage, PanelRequest, PanelState } from './chatRelay.js';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const log = $('log');
const input = $<HTMLTextAreaElement>('input');
const modelBox = $<HTMLInputElement>('model');

let port: chrome.runtime.Port;
let windowId = -1;
/** True from sending a message until the agent finishes its turn. */
let busy = false;
let reply: HTMLElement | null = null;
const tools = new Map<string, HTMLElement>();

const send = (req: PanelRequest) => port.postMessage(req);

/** Everything is added as plain text: replies can quote web pages, which must never become markup. */
function add(className: string, text: string): HTMLElement {
  const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
  const el = Object.assign(document.createElement('div'), { className, textContent: text });
  log.append(el);
  if (atBottom) log.scrollTop = log.scrollHeight;
  return el;
}

function setBusy(value: boolean) {
  busy = value;
  $('stop').hidden = !value;
  $<HTMLButtonElement>('send').disabled = value;
}

function render(state: PanelState) {
  const gate = $('gate');
  gate.hidden = state.blocked === null;
  $('composer').hidden = state.blocked !== null;
  $('gate-chat').hidden = state.blocked !== 'chat_consent';
  $('gate-setup').hidden = state.blocked !== 'consent' && state.blocked !== 'disconnected';
  const titles = {
    consent: ['Devin Chrome Extension is off', 'Review how your data is used and accept it first.'],
    chat_consent: ['Before you use the chat panel', ''],
    paused: ['Paused', 'Resume from the Devin Chrome Extension toolbar popup.'],
    disconnected: ['Local helper not connected', 'The chat panel needs the Devin Chrome Extension helper on this computer.'],
  } as const;
  if (state.blocked) {
    const [title, text] = titles[state.blocked];
    $('gate-title').textContent = title;
    $('gate-text').textContent = text;
    setBusy(false);
  }
  if (document.activeElement !== modelBox) modelBox.value = state.model;
  if (!state.running) $('model-name').textContent = '';
}

function onMessage(message: PanelMessage) {
  if (message.type === 'state') return render(message.state);
  if (message.type === 'shared') {
    add('info', `Shared with Devin: ${message.title} (${message.url})`);
    return;
  }
  const e = message.event;
  if (e.kind === 'ready') {
    $('model-name').textContent = e.model ?? '';
  } else if (e.kind === 'text') {
    reply ??= add('msg agent', '');
    reply.textContent += e.text;
    log.scrollTop = log.scrollHeight;
  } else if (e.kind === 'tool') {
    // Text after a tool call is a new paragraph of the reply.
    reply = null;
    const row = tools.get(e.id) ?? add('tool', '');
    tools.set(e.id, row);
    row.className = `tool ${e.status}`;
    row.textContent = e.status === 'failed' ? `${e.title} (failed)` : e.title;
  } else if (e.kind === 'notice') {
    add('info', e.text);
  } else if (e.kind === 'error') {
    add('msg error', e.text);
    setBusy(false);
  } else if (e.kind === 'turn_end') {
    reply = null;
    if (e.reason !== 'end_turn') add('info', e.reason === 'cancelled' ? 'Stopped.' : `The agent stopped: ${e.reason}.`);
    setBusy(false);
  } else if (e.kind === 'ended') {
    reply = null;
    add(e.error ? 'msg error' : 'info', e.text);
    setBusy(false);
  }
}

function submit() {
  const text = input.value.trim();
  if (!text || busy) return;
  input.value = '';
  reply = null;
  add('msg user', text);
  setBusy(true);
  send({ type: 'prompt', text });
}

function open() {
  port = chrome.runtime.connect({ name: 'sidepanel' });
  port.onMessage.addListener(onMessage);
  port.onDisconnect.addListener(() => {
    // The service worker restarted, which also ended any agent.
    setBusy(false);
    setTimeout(open, 500);
  });
  send({ type: 'init', windowId });
}

$('send').addEventListener('click', submit);
input.addEventListener('keydown', (e) => {
  // Enter also confirms input method candidates (e.g. Chinese); those must not send.
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    submit();
  }
});
$('stop').addEventListener('click', () => send({ type: 'cancel' }));
$('new').addEventListener('click', () => {
  log.textContent = '';
  tools.clear();
  reply = null;
  setBusy(false);
  send({ type: 'new' });
});
$('share').addEventListener('click', () => send({ type: 'share_tab' }));
$('accept-chat').addEventListener('click', () => send({ type: 'chat_consent', accept: true }));
$('off').addEventListener('click', () => send({ type: 'chat_consent', accept: false }));
modelBox.addEventListener('change', () => send({ type: 'model', model: modelBox.value }));
$('gate-setup').addEventListener('click', () => void chrome.tabs.create({ url: chrome.runtime.getURL('onboarding.html') }));

void chrome.windows.getCurrent().then((w) => {
  windowId = w.id!;
  open();
  // Consent, pause and the connection can change elsewhere.
  chrome.storage.onChanged.addListener(() => send({ type: 'init', windowId }));
  setInterval(() => send({ type: 'init', windowId }), 3000);
});
