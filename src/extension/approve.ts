import type { ApprovalInfo, PageRequest } from './background.js';
import type { Decision } from './permissions.js';

const $ = (id: string) => document.getElementById(id) as HTMLButtonElement;
const id = new URLSearchParams(location.search).get('id') ?? '';
const send = <T>(req: PageRequest) => chrome.runtime.sendMessage(req) as Promise<T>;

const decide = async (decision: Decision) => {
  await send({ type: 'approval_decision', id, decision });
  window.close();
};

$('deny').addEventListener('click', () => void decide('deny'));
const allow = [$('session-allow'), $('always-allow')];
for (const button of allow) button.addEventListener('click', () => void decide(button.dataset.decision as Decision));

void send<ApprovalInfo | null>({ type: 'approval_info', id }).then((info) => {
  if (!info) return window.close();
  if (info.plan) {
    document.getElementById('title')!.textContent = 'Approve this plan?';
    document.getElementById('scope')!.textContent = 'Devin will be able to read pages on these sites and act on them, using your logins.';
    $('host').textContent = info.plan.domains.join('\n');
    const list = document.getElementById('steps')!;
    for (const step of info.plan.approach) list.append(Object.assign(document.createElement('li'), { textContent: step }));
    document.getElementById('always-allow')!.hidden = true;
    $('session-allow').textContent = 'Allow these sites for this session';
  } else {
    $('host').textContent = info.host;
  }
  $('session').textContent = `Session ${info.sessionId.slice(0, 8)}.`;
  $('deny').focus();
  // The window grabs focus, so ignore a click or key press that was meant for something else.
  setTimeout(() => allow.forEach((b) => (b.disabled = false)), 700);
});
