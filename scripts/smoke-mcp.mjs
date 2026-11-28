// End-to-end smoke test through the real MCP stdio server, as Devin would use it.
// Needs Chrome running with the extension (e.g. `node scripts/dev-chrome.mjs`).
//
// A non-local url opens the extension's approval window: allow it, or pass a localhost url.
//
//   node scripts/smoke-mcp.mjs [url]
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const url = process.argv[2] ?? 'https://example.com';
// Pass the whole environment: by default the SDK drops variables such as DEVIN_CHROME_EXT_RUN_DIR.
const client = new Client({ name: 'smoke', version: '0' });
await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(root, 'dist/host/cli.js'), 'mcp'], env: process.env, stderr: 'inherit' }));

const { tools } = await client.listTools();
console.log(`tools (${tools.length}): ${tools.map((t) => t.name).join(', ')}`);

let failed = false;
const call = async (name, args) => {
  const r = await client.callTool({ name, arguments: args });
  const summary = r.content.map((c) => (c.type === 'text' ? c.text.split('\n').slice(0, 6).join('\n  ') : `[${c.type} ${c.mimeType} ${Math.round(c.data.length / 1024)}KB b64]`)).join('\n  ');
  console.log(`${r.isError ? '✗' : '✓'} ${name} ${JSON.stringify(args)}\n  ${summary}`);
  if (r.isError) failed = true;
  return r;
};

await call('tabs_context', { createIfEmpty: true });
await call('navigate', { url });
await call('find', { query: 'link' });
await call('read_page', { filter: 'interactive' });
await call('computer', { action: 'screenshot' });
await call('get_page_text', { max_chars: 1000 });
await client.close();
process.exit(failed ? 1 : 0);
