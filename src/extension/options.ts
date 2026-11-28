import type { Options, PageRequest } from './background.js';

const list = document.getElementById('shortcuts')!;
const name = document.getElementById('name') as HTMLInputElement;
const send = (req: PageRequest) => chrome.runtime.sendMessage(req) as Promise<Options>;

function row(shortcut: { id?: string; command: string; prompt: string }) {
  const box = document.createElement('fieldset');
  if (shortcut.id) box.dataset.id = shortcut.id;
  const command = Object.assign(document.createElement('input'), { placeholder: 'Command name, e.g. check-signup', value: shortcut.command });
  const prompt = Object.assign(document.createElement('textarea'), { placeholder: 'What the agent should do', value: shortcut.prompt });
  const remove = Object.assign(document.createElement('button'), { type: 'button', textContent: 'Remove' });
  remove.addEventListener('click', () => box.remove());
  box.append(command, prompt, remove);
  list.append(box);
}

function render(options: Options) {
  name.value = options.identity.name;
  list.textContent = '';
  for (const s of options.shortcuts) row(s);
}

document.getElementById('add')!.addEventListener('click', () => row({ command: '', prompt: '' }));
document.getElementById('save')!.addEventListener('click', async () => {
  const shortcuts = [...list.querySelectorAll('fieldset')].map((box) => ({
    id: box.dataset.id,
    command: box.querySelector('input')!.value,
    prompt: box.querySelector('textarea')!.value,
  }));
  render(await send({ type: 'options', save: { name: name.value, shortcuts } }));
  document.getElementById('saved')!.textContent = 'Saved.';
});

void send({ type: 'options' }).then(render);
