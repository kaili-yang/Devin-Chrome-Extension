// Launch an isolated Chrome profile with the unpacked extension loaded, for development and e2e checks.
// Branded Chrome ignores --load-extension (since 137), so the extension is loaded over the DevTools pipe
// with Extensions.loadUnpacked, which needs --enable-unsafe-extension-debugging.
//
//   node scripts/dev-chrome.mjs [--profile DIR] [--chrome PATH]
import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const arg = (name) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const chrome =
  arg('--chrome') ??
  process.env.CHROME_PATH ??
  (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : 'google-chrome');
const profile = arg('--profile') ?? mkdtempSync(join(tmpdir(), 'devin-chrome-extension-profile-'));
const extensionPath = join(root, 'dist/extension');

// With a custom --user-data-dir Chrome looks for native host manifests inside that directory,
// so copy the one written by `devin-chrome-extension install`.
const hostManifestName = 'io.github.kaili_yang.devin_chrome_extension.json';
const installedManifest =
  // DEVIN_CHROME_EXT_HOST_MANIFEST points tests at a throwaway registration instead of the user's own.
  process.env.DEVIN_CHROME_EXT_HOST_MANIFEST ??
  (process.platform === 'darwin'
    ? join(homedir(), 'Library/Application Support/Google/Chrome/NativeMessagingHosts', hostManifestName)
    : join(process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'google-chrome/NativeMessagingHosts', hostManifestName));
console.log(`Native host registration: ${installedManifest}`);
if (!existsSync(installedManifest)) {
  console.error(`Missing ${installedManifest}. Run \`node dist/host/cli.js install\` first.`);
  process.exit(1);
}
mkdirSync(join(profile, 'NativeMessagingHosts'), { recursive: true });
copyFileSync(installedManifest, join(profile, 'NativeMessagingHosts', hostManifestName));

const proc = spawn(
  chrome,
  [
    `--user-data-dir=${profile}`,
    '--remote-debugging-pipe',
    '--enable-unsafe-extension-debugging',
    '--no-first-run',
    '--no-default-browser-check',
    ...(arg('--port') ? [`--remote-debugging-port=${arg('--port')}`] : []),
    'about:blank',
  ],
  { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'] },
);

const toChrome = proc.stdio[3];
const fromChrome = proc.stdio[4];
let buf = '';
const waiters = new Map();
fromChrome.on('data', (chunk) => {
  buf += chunk.toString();
  let i;
  while ((i = buf.indexOf('\0')) >= 0) {
    const msg = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    if (msg.id && waiters.has(msg.id)) {
      waiters.get(msg.id)(msg);
      waiters.delete(msg.id);
    }
  }
});
let nextId = 1;
const send = (method, params) =>
  new Promise((resolve) => {
    const id = nextId++;
    waiters.set(id, resolve);
    toChrome.write(JSON.stringify({ id, method, params }) + '\0');
  });

const res = await send('Extensions.loadUnpacked', { path: extensionPath });
if (res.error) {
  console.error('Extensions.loadUnpacked failed:', res.error.message);
  proc.kill();
  process.exit(1);
}
console.log(`Chrome running (pid ${proc.pid}) with extension ${res.result.id}`);
console.log(`Profile: ${profile}`);
console.log('Press Ctrl+C to quit.');
const quit = () => {
  proc.kill();
  process.exit(0);
};
process.on('SIGINT', quit);
process.on('SIGTERM', quit);
proc.on('exit', (code) => {
  console.log(`Chrome exited (${code})`);
  process.exit(0);
});
