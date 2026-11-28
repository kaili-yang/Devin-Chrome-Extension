import { build, context } from 'esbuild';
import { chmod, cp, mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { thirdPartyNotices } from './notices.mjs';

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
      approve: join(root, 'src/extension/approve.ts'),
      connect: join(root, 'src/extension/connectPage.ts'),
      options: join(root, 'src/extension/options.ts'),
      onboarding: join(root, 'src/extension/onboarding.ts'),
      sidepanel: join(root, 'src/extension/sidepanel.ts'),
    },
    outdir: outExt,
    format: 'esm',
    platform: 'browser',
    // The store allows minification (not obfuscation).
    minify: !watch,
  },
  {
    // Injected with chrome.scripting.executeScript({ files }) — must be a classic script.
    ...common,
    entryPoints: {
      'content/a11y': join(root, 'src/extension/content/a11y.ts'),
      'content/indicator': join(root, 'src/extension/content/indicator.ts'),
    },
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
  const results = await Promise.all(configs.map((c) => build({ ...c, metafile: true, absWorkingDir: root })));
  const [extension, content, host] = results.map((r) => r.metafile);
  // Every distributed copy carries the project licence and those of the bundled packages.
  for (const [dir, metas] of [[outExt, [extension, content]], [outHost, [host]]]) {
    await cp(join(root, 'LICENSE'), join(dir, 'LICENSE'));
    await writeFile(join(dir, 'THIRD_PARTY_NOTICES.md'), thirdPartyNotices(root, metas));
  }
  await chmod(join(outHost, 'cli.js'), 0o755);
}
