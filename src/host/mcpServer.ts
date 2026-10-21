import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { readFile, stat } from 'node:fs/promises';
import { basename, extname, isAbsolute } from 'node:path';
import { errorResult, type ToolResult } from '../shared/protocol.js';
import { toolDescriptions, toolShapes, type ToolName } from '../shared/tools.js';

export interface ToolCaller {
  call(tool: string, args: Record<string, unknown>): Promise<ToolResult>;
}

/** Native messaging caps host → extension frames at 1 MB; base64 inflates by 4/3. */
export const MAX_UPLOAD_BYTES = 700 * 1024;

const MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.csv': 'text/csv',
  '.json': 'application/json',
  '.html': 'text/html',
  '.zip': 'application/zip',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};

class UserError extends Error {}

/** The extension cannot read the local filesystem, so file_upload paths are inlined as base64 here. */
async function inlineFiles(args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const { paths, ...rest } = args as { paths: string[] };
  let total = 0;
  const files = [];
  for (const p of paths) {
    if (!isAbsolute(p)) throw new UserError(`file_upload paths must be absolute: ${p}`);
    const info = await stat(p).catch(() => null);
    if (!info?.isFile()) throw new UserError(`Not a file: ${p}`);
    total += info.size;
    if (total > MAX_UPLOAD_BYTES) throw new UserError(`file_upload is limited to ${MAX_UPLOAD_BYTES / 1024} KB in total.`);
    files.push({
      name: basename(p),
      mimeType: MIME[extname(p).toLowerCase()] ?? 'application/octet-stream',
      data: (await readFile(p)).toString('base64'),
    });
  }
  return { ...rest, files };
}

export async function prepareArgs(tool: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  if (tool === 'file_upload') return inlineFiles(args);
  if (tool === 'browser_batch') {
    const actions = (args.actions as Array<{ name: string; input: Record<string, unknown> }>) ?? [];
    return { actions: await Promise.all(actions.map(async (a) => ({ name: a.name, input: await prepareArgs(a.name, a.input) }))) };
  }
  return args;
}

export function createMcpServer(caller: ToolCaller, version: string): McpServer {
  const server = new McpServer(
    { name: 'devin-chrome', version },
    {
      instructions:
        'Browser automation in the user\'s own Chrome (shares their logins). Start with tabs_context (createIfEmpty: true), ' +
        'then navigate. Use read_page or find to get element refs, and prefer form_input / computer with ref over coordinates. ' +
        'Take a screenshot to verify visual state. If you hit a login page or CAPTCHA, ask the user to handle it. ' +
        'Never enter passwords, payment details or other secrets unless the user explicitly provided them for this task.',
    },
  );

  for (const name of Object.keys(toolShapes) as ToolName[]) {
    server.registerTool(
      name,
      { description: toolDescriptions[name], inputSchema: toolShapes[name] },
      async (args: Record<string, unknown>) => {
        let result: ToolResult;
        try {
          result = await caller.call(name, await prepareArgs(name, args));
        } catch (err) {
          if (!(err instanceof UserError)) throw err;
          result = errorResult(err.message);
        }
        return { ...result };
      },
    );
  }
  return server;
}
