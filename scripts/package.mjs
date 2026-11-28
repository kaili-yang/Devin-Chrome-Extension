// Build a Chrome Web Store upload: dist/devin-chrome-extension-<version>.zip
// The store assigns its own key/id, and rejects packages whose manifest carries "key"; source maps are dropped.
import { execFileSync } from 'node:child_process';
import { cpSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
execFileSync(process.execPath, [join(root, 'scripts/build.mjs')], { stdio: 'inherit' });

const stage = join(tmpdir(), `devin-chrome-extension-store-${process.pid}`);
rmSync(stage, { recursive: true, force: true });
cpSync(join(root, 'dist/extension'), stage, { recursive: true });

const manifestPath = join(stage, 'manifest.json');
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
delete manifest.key;
writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');

// Drop source maps and the comments that point at them.
const strip = (dir) => {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) strip(p);
    // Source maps, and files macOS Finder drops into folders it has shown.
    else if (name.endsWith('.map') || name === '.DS_Store') rmSync(p);
    else if (name.endsWith('.js')) writeFileSync(p, readFileSync(p, 'utf8').replace(/\n\/\/# sourceMappingURL=.*\s*$/, '\n'));
  }
};
strip(stage);

const out = join(root, 'dist', `devin-chrome-extension-${manifest.version}.zip`);
rmSync(out, { force: true });
execFileSync('zip', ['-qr', '-X', out, '.'], { cwd: stage });
rmSync(stage, { recursive: true, force: true });
console.log(`Store package: ${out}`);
if (/STORE_EXTENSION_IDS[^=]*=\s*\[\]/.test(readFileSync(join(root, 'src/shared/protocol.ts'), 'utf8'))) {
  console.warn(
    'WARNING: STORE_EXTENSION_IDS is empty (src/shared/protocol.ts). The store build gets a new extension id that the\n' +
      'native host will reject. After uploading the first draft, add its id there and release the local helper again.',
  );
}
