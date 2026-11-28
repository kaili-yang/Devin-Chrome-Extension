import type { PageRequest, PopupStatus } from './background.js';
import { hasConsent } from './settings.js';

const $ = (id: string) => document.getElementById(id)!;
const send = (req: PageRequest) => chrome.runtime.sendMessage(req) as Promise<PopupStatus>;

function render(status: PopupStatus) {
  const on = hasConsent(status.settings);
  $('state').textContent = on ? 'Devin Chrome Extension is on. You agreed to the data use described above.' : 'Devin Chrome Extension is off. Nothing is collected or sent.';
  $('accept').hidden = on;
  $('decline').textContent = on ? 'Withdraw my agreement and turn off' : 'Do not turn on';
}

$('extension-id').textContent = chrome.runtime.id;
$('accept').addEventListener('click', async () => render(await send({ type: 'consent', accept: true })));
$('decline').addEventListener('click', async () => render(await send({ type: 'consent', accept: false })));
void send({ type: 'status' }).then(render);
