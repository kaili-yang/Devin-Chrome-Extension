import { mkdirSync, mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MAX_LONG_EDGE, MAX_PIXELS, screenshotSize } from '../../src/extension/image.js';
import { isBlocked } from '../../src/extension/settings.js';
import { extensionIdFromKey, extensionIdFromManifest, install, uninstall } from '../../src/host/install.js';
import { NATIVE_HOST_NAME } from '../../src/shared/protocol.js';

const manifestPath = join(import.meta.dirname, '../../static/manifest.json');

describe('screenshotSize', () => {
  it('keeps small viewports at CSS size', () => {
    expect(screenshotSize(1000, 700)).toEqual({ width: 1000, height: 700, cssPerPixel: 1 });
  });
  it('downscales large viewports and reports the scale', () => {
    const s = screenshotSize(2560, 1440);
    expect(Math.max(s.width, s.height)).toBeLessThanOrEqual(MAX_LONG_EDGE);
    expect(s.width * s.height).toBeLessThanOrEqual(MAX_PIXELS * 1.01);
    expect(s.cssPerPixel * s.width).toBeCloseTo(2560);
  });
});

describe('isBlocked', () => {
  it('matches hosts and subdomains only', () => {
    expect(isBlocked('https://bank.com/x', ['bank.com'])).toBe('bank.com');
    expect(isBlocked('https://www.bank.com/x', ['*.bank.com'])).toBe('bank.com');
    expect(isBlocked('https://notbank.com/', ['bank.com'])).toBeNull();
    expect(isBlocked('about:blank', ['bank.com'])).toBeNull();
  });

  it('cannot be bypassed by trailing dots, blob URLs or how the user typed the host', () => {
    expect(isBlocked('https://bank.com./x', ['bank.com'])).toBe('bank.com');
    expect(isBlocked('blob:https://bank.com/1234', ['bank.com'])).toBe('bank.com');
    for (const typed of ['https://Bank.com', 'bank.com/', 'bank.com/login?x=1', 'bank.com:443', 'bank.com.']) {
      expect(isBlocked('https://www.bank.com/', [typed]), typed).toBe('bank.com');
    }
    expect(isBlocked('https://xn--fsqu00a.com/', ['例子.com'])).toBe('xn--fsqu00a.com');
    expect(isBlocked('https://other.com/', ['', '  ', 'https://'])).toBeNull();
  });
});

describe('install', () => {
  it('derives the stable extension id from the manifest key', () => {
    expect(extensionIdFromManifest(manifestPath)).toBe('nilneddnppfiiemdobniijeookebeflm');
    expect(extensionIdFromKey('AAAA')).toMatch(/^[a-p]{32}$/);
  });

  it('writes a wrapper and host manifests for installed browsers, and removes them', () => {
    const home = mkdtempSync(join(tmpdir(), 'dc-home-'));
    const state = join(home, 'state');
    // Pretend Edge is installed; Brave is not.
    const edgeRoot = join(home, 'Library/Application Support/Microsoft Edge');
    mkdirSync(edgeRoot, { recursive: true });
    const r = install({ cliPath: "/opt/it's here/cli.js", extensionManifestPath: manifestPath, nodePath: '/usr/bin/node', home, os: 'darwin', stateDirectory: state });
    expect(r.manifests).toHaveLength(2);
    const m = JSON.parse(readFileSync(r.manifests[0]!, 'utf8'));
    expect(m).toMatchObject({ name: NATIVE_HOST_NAME, type: 'stdio', path: join(state, 'native-host'), allowed_origins: ['chrome-extension://nilneddnppfiiemdobniijeookebeflm/', 'chrome-extension://jkkbjjckalbkchkgkjmbnggengbhjihl/'] });
    const wrapper = readFileSync(r.wrapperPath, 'utf8');
    expect(wrapper).toContain(`'/opt/it'\\''s here/cli.js' native-host`);
    expect(statSync(r.wrapperPath).mode & 0o111).toBeTruthy();
    expect(uninstall({ home, os: 'darwin', stateDirectory: state })).toHaveLength(2);
  });

  it('also allows extra extension ids, and rejects malformed ones', () => {
    const home = mkdtempSync(join(tmpdir(), 'dc-home-'));
    const base = { cliPath: '/x/cli.js', extensionManifestPath: manifestPath, home, os: 'darwin' as const, stateDirectory: join(home, 'state') };
    const store = 'a'.repeat(32);
    const r = install({ ...base, extraExtensionIds: [store] });
    expect(JSON.parse(readFileSync(r.manifests[0]!, 'utf8')).allowed_origins).toEqual([
      'chrome-extension://nilneddnppfiiemdobniijeookebeflm/',
      // The published store id is always allowed.
      'chrome-extension://jkkbjjckalbkchkgkjmbnggengbhjihl/',
      `chrome-extension://${store}/`,
    ]);
    expect(() => install({ ...base, extraExtensionIds: ['*'] })).toThrow(/Invalid extension id/);
  });
});
