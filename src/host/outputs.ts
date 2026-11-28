import { mkdir, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import type { ContentBlock, ToolResult } from '../shared/protocol.js';
import { stateDir } from './paths.js';

export function outputDir(env = process.env): string {
  return env.DEVIN_CHROME_EXT_OUTPUT_DIR ?? join(stateDir(), 'outputs');
}

/** A bare file name with the given extension: the agent never chooses the folder. */
export function safeName(requested: unknown, fallback: string, extension: string): string {
  const base = typeof requested === 'string' ? basename(requested).replace(/[^\p{L}\p{N}._ -]/gu, '_').replace(/^\.+/, '') : '';
  const name = base || fallback;
  return name.toLowerCase().endsWith(extension) ? name : `${name}${extension}`;
}

interface Wanted {
  /** One entry per image block that should become a file, by its position in the result. */
  save: Map<number, { name: string; keep: boolean }>;
}

async function write(dir: string, name: string, data: string): Promise<string> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  // Never overwrite: add a number instead.
  for (let n = 0; ; n++) {
    const path = join(dir, n ? name.replace(/(\.\w+)$/, `-${n}$1`) : name);
    try {
      await writeFile(path, Buffer.from(data, 'base64'), { flag: 'wx', mode: 0o600 });
      return path;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
  }
}

/**
 * Save GIF exports (replacing the image, which is too large for a model) and screenshots taken with
 * save_to_disk (keeping the image). Also covers the same calls made inside browser_batch.
 */
export async function saveImages(tool: string, args: Record<string, unknown>, result: ToolResult, dir: string): Promise<ToolResult> {
  const actions =
    tool === 'browser_batch' ? ((args.actions as Array<{ name: string; input: Record<string, unknown> }>) ?? []) : [{ name: tool, input: args }];
  const toDisk = actions.some((a) => a.name === 'computer' && a.input.save_to_disk === true);
  const gifNames = actions.filter((a) => a.name === 'gif_creator').map((a) => a.input.filename);
  const wanted: Wanted = { save: new Map() };
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  let gifs = 0;
  result.content.forEach((block, i) => {
    if (block.type !== 'image') return;
    if (block.mimeType === 'image/gif') wanted.save.set(i, { name: safeName(gifNames[gifs++], `recording-${stamp}`, '.gif'), keep: false });
    else if (toDisk) wanted.save.set(i, { name: `screenshot-${stamp}.jpg`, keep: true });
  });
  if (!wanted.save.size) return result;
  const content: ContentBlock[] = [];
  for (const [i, block] of result.content.entries()) {
    const job = wanted.save.get(i);
    if (!job || block.type !== 'image') {
      content.push(block);
      continue;
    }
    const path = await write(dir, job.name, block.data);
    if (job.keep) content.push(block);
    content.push({ type: 'text', text: `Saved to ${path}` });
  }
  return { ...result, content };
}
