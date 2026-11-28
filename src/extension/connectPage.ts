import type { PageRequest } from './background.js';

const requestId = Number(new URLSearchParams(location.search).get('id'));
document.getElementById('connect')!.addEventListener('click', () => void chrome.runtime.sendMessage({ type: 'connect_accept', requestId } satisfies PageRequest));
document.getElementById('close')!.addEventListener('click', () => window.close());
