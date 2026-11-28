// Collect the licences of every third-party package that esbuild bundled, so that releases carry them.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

export function thirdPartyNotices(root, metafiles) {
  const dirs = new Set();
  for (const meta of metafiles) {
    for (const input of Object.keys(meta.inputs)) {
      const m = input.match(/^(.*node_modules\/(?:@[^/]+\/)?[^/@][^/]*)\//);
      if (m && !m[1].endsWith('node_modules/.pnpm')) dirs.add(m[1]);
    }
  }
  const sections = new Map();
  for (const dir of dirs) {
    const path = join(root, dir);
    const pkg = JSON.parse(readFileSync(join(path, 'package.json'), 'utf8'));
    const file = existsSync(path) && readdirSync(path).find((n) => /^(licen[cs]e|copying)(\.|$)/i.test(n));
    const text = file ? readFileSync(join(path, file), 'utf8').trim() : `(No licence file in the package; package.json declares: ${pkg.license}.)`;
    sections.set(`${pkg.name}@${pkg.version}`, `## ${pkg.name} ${pkg.version} (${pkg.license})\n\n${text}`);
  }
  return `# Third-party software\n\n${[...sections.keys()].sort().map((k) => sections.get(k)).join('\n\n---\n\n')}\n`;
}
