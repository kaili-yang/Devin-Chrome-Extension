import { build, context } from 'esbuild';
import { chmod, cp, mkdir, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const watch = process.argv.includes('--watch');
const outExt = join(root, 'dist/extension');
const outHost = join(root, 'dist/host');

await rm(join(root, 'dist'), { recursive: true, force: true });
await mkdir(outExt, { recursive: true });
await cp(join(root, 'static'), outExt, { recursive: true });

const common = { bundle: true, sourcemap: 'linked', logLevel: 'info', target: 'es2022' };

const configs = [
  {
    ...common,
    entryPoints: {
      background: join(root, 'src/extension/background.ts'),
      popup: join(root, 'src/extension/popup.ts'),
    },
    outdir: outExt,
    format: 'esm',
    platform: 'browser',
  },
  {
    // Injected with chrome.scripting.executeScript({ files }) — must be a classic script.
    ...common,
    entryPoints: { 'content/a11y': join(root, 'src/extension/content/a11y.ts') },
    outdir: outExt,
    format: 'iife',
    platform: 'browser',
  },
  {
    ...common,
    entryPoints: { cli: join(root, 'src/host/cli.ts') },
    outdir: outHost,
    format: 'esm',
    platform: 'node',
    target: 'node22',
    banner: {
      js: "#!/usr/bin/env node\nimport { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);",
    },
  },
];

if (watch) {
  for (const c of configs) await (await context(c)).watch();
} else {
  await Promise.all(configs.map((c) => build(c)));
  await chmod(join(outHost, 'cli.js'), 0o755);
}
