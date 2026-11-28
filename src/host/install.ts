import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, platform } from 'node:os';
import { dirname, join } from 'node:path';
import { LEGACY_HOST_NAMES, NATIVE_HOST_NAME, STORE_EXTENSION_IDS } from '../shared/protocol.js';
import { stateDir } from './paths.js';

/** Chrome derives an extension's id from the SHA-256 of its public key, hex digits mapped 0-f → a-p. */
export function extensionIdFromKey(base64Key: string): string {
  const hex = createHash('sha256').update(Buffer.from(base64Key, 'base64')).digest('hex').slice(0, 32);
  return [...hex].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join('');
}

export function extensionIdFromManifest(manifestPath: string): string {
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { key?: string };
  if (!manifest.key) throw new Error(`${manifestPath} has no "key"; cannot derive a stable extension id`);
  return extensionIdFromKey(manifest.key);
}

export interface BrowserTarget {
  name: string;
  /** Profile root; the browser counts as installed when it exists. */
  root: string;
}

export function browserTargets(home = homedir(), os = platform()): BrowserTarget[] {
  if (os === 'darwin') {
    const as = join(home, 'Library', 'Application Support');
    return [
      { name: 'Google Chrome', root: join(as, 'Google', 'Chrome') },
      { name: 'Google Chrome Beta', root: join(as, 'Google', 'Chrome Beta') },
      { name: 'Google Chrome Canary', root: join(as, 'Google', 'Chrome Canary') },
      { name: 'Chromium', root: join(as, 'Chromium') },
      { name: 'Microsoft Edge', root: join(as, 'Microsoft Edge') },
      { name: 'Brave', root: join(as, 'BraveSoftware', 'Brave-Browser') },
      { name: 'Arc', root: join(as, 'Arc', 'User Data') },
      { name: 'Vivaldi', root: join(as, 'Vivaldi') },
    ];
  }
  if (os === 'linux') {
    const cfg = process.env.XDG_CONFIG_HOME ?? join(home, '.config');
    return [
      { name: 'Google Chrome', root: join(cfg, 'google-chrome') },
      { name: 'Google Chrome Beta', root: join(cfg, 'google-chrome-beta') },
      { name: 'Chromium', root: join(cfg, 'chromium') },
      { name: 'Microsoft Edge', root: join(cfg, 'microsoft-edge') },
      { name: 'Brave', root: join(cfg, 'BraveSoftware', 'Brave-Browser') },
      { name: 'Vivaldi', root: join(cfg, 'vivaldi') },
    ];
  }
  throw new Error(`Unsupported platform: ${os}. macOS and Linux are supported.`);
}

export function hostManifestPath(target: BrowserTarget, name: string = NATIVE_HOST_NAME): string {
  return join(target.root, 'NativeMessagingHosts', `${name}.json`);
}

function removeLegacy(target: BrowserTarget): void {
  for (const name of LEGACY_HOST_NAMES) rmSync(hostManifestPath(target, name), { force: true });
}

export interface InstallOptions {
  cliPath: string;
  extensionManifestPath: string;
  nodePath?: string;
  home?: string;
  os?: NodeJS.Platform;
  stateDirectory?: string;
  /** Ids to allow besides the unpacked build and the published store ids. */
  extraExtensionIds?: string[];
}

export interface InstallResult {
  extensionId: string;
  allowedIds: string[];
  wrapperPath: string;
  manifests: string[];
}

/**
 * Registers the native messaging host with every installed Chromium browser. Chrome launches hosts
 * with a minimal environment (no nvm/asdf PATH), so the wrapper pins the absolute node binary.
 */
export function install(opts: InstallOptions): InstallResult {
  const extensionId = extensionIdFromManifest(opts.extensionManifestPath);
  const allowedIds = [...new Set([extensionId, ...STORE_EXTENSION_IDS, ...(opts.extraExtensionIds ?? [])])];
  for (const id of allowedIds) {
    if (!/^[a-p]{32}$/.test(id)) throw new Error(`Invalid extension id "${id}": expected 32 letters from a to p.`);
  }
  const dir = opts.stateDirectory ?? stateDir();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const wrapperPath = join(dir, 'native-host');
  const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
  writeFileSync(wrapperPath, `#!/bin/sh\nexec ${q(opts.nodePath ?? process.execPath)} ${q(opts.cliPath)} native-host "$@"\n`);
  chmodSync(wrapperPath, 0o755);

  const hostManifest = {
    name: NATIVE_HOST_NAME,
    description: 'Devin Chrome Extension native messaging host',
    path: wrapperPath,
    type: 'stdio',
    allowed_origins: allowedIds.map((id) => `chrome-extension://${id}/`),
  };
  const manifests: string[] = [];
  for (const target of browserTargets(opts.home, opts.os)) {
    // Always register Chrome so installing the browser later just works.
    if (target.name !== 'Google Chrome' && !existsSync(target.root)) continue;
    removeLegacy(target);
    const path = hostManifestPath(target);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(hostManifest, null, 2) + '\n');
    manifests.push(path);
  }
  return { extensionId, allowedIds, wrapperPath, manifests };
}

export function uninstall(opts: { home?: string; os?: NodeJS.Platform; stateDirectory?: string } = {}): string[] {
  const removed: string[] = [];
  for (const target of browserTargets(opts.home, opts.os)) {
    removeLegacy(target);
    const path = hostManifestPath(target);
    if (existsSync(path)) {
      rmSync(path);
      removed.push(path);
    }
  }
  rmSync(join(opts.stateDirectory ?? stateDir(), 'native-host'), { force: true });
  return removed;
}
