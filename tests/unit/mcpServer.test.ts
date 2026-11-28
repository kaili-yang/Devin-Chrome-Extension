import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createMcpServer, defaultUploadRoots, prepareArgs, type ToolCaller } from '../../src/host/mcpServer.js';
import type { ToolResult } from '../../src/shared/protocol.js';
import { toolShapes } from '../../src/shared/tools.js';

async function connect(caller: ToolCaller, uploadRoots?: string[]) {
  const server = createMcpServer(caller, 'test', uploadRoots);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 't', version: '0' });
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

describe('MCP server', () => {
  it('advertises every browser tool with a JSON schema', async () => {
    const client = await connect({ call: async () => ({ content: [] }) });
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(Object.keys(toolShapes).sort());
    const computer = tools.find((t) => t.name === 'computer')!;
    expect(computer.inputSchema.required).toEqual(['action', 'tabId']);
    expect(Object.keys(computer.inputSchema.properties ?? {})).toContain('coordinate');
  });

  it('forwards calls and results, including images', async () => {
    const calls: Array<[string, unknown]> = [];
    const client = await connect({
      call: async (tool, args): Promise<ToolResult> => {
        calls.push([tool, args]);
        return { content: [{ type: 'image', data: 'AAAA', mimeType: 'image/jpeg' }, { type: 'text', text: 'ok' }] };
      },
    });
    const r = await client.callTool({ name: 'computer', arguments: { action: 'screenshot', tabId: 1 } });
    expect(calls).toEqual([['computer', { action: 'screenshot', tabId: 1 }]]);
    expect(r.content).toEqual([{ type: 'image', data: 'AAAA', mimeType: 'image/jpeg' }, { type: 'text', text: 'ok' }]);
  });

  it('rejects invalid arguments before reaching the browser', async () => {
    let called = false;
    const client = await connect({ call: async () => ((called = true), { content: [] }) });
    const r = await client.callTool({ name: 'computer', arguments: { action: 'fly' } });
    expect(r.isError).toBe(true);
    expect(called).toBe(false);
  });

  it('inlines file_upload paths as base64, also inside browser_batch', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dc-up-'));
    const file = join(dir, 'cv.pdf');
    writeFileSync(file, 'hello');
    const calls: Array<[string, any]> = [];
    const client = await connect({ call: async (tool, args) => (calls.push([tool, args]), { content: [{ type: 'text', text: 'ok' }] }) }, [dir]);
    await client.callTool({ name: 'file_upload', arguments: { paths: [file], ref: 'ref_1', tabId: 1 } });
    expect(calls[0]).toEqual(['file_upload', { ref: 'ref_1', tabId: 1, files: [{ name: 'cv.pdf', mimeType: 'application/pdf', data: Buffer.from('hello').toString('base64') }] }]);
    await client.callTool({ name: 'browser_batch', arguments: { actions: [{ name: 'file_upload', input: { paths: [file], ref: 'ref_2' } }] } });
    expect(calls[1]![1].actions[0].input.files[0].name).toBe('cv.pdf');

    const bad = await client.callTool({ name: 'file_upload', arguments: { paths: ['relative.txt'], ref: 'ref_1', tabId: 1 } });
    expect(bad).toMatchObject({ isError: true, content: [{ text: expect.stringMatching(/absolute/) }] });
  });
});

describe('file_upload limits', () => {
  it('refuses files outside the allowed folders, hidden files, key files and symlink escapes', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dc-root-'));
    const outside = join(mkdtempSync(join(tmpdir(), 'dc-out-')), 'notes.txt');
    writeFileSync(outside, 'x');
    mkdirSync(join(root, '.ssh'));
    for (const name of ['.env', '.ssh/config', 'server.pem', 'id_ed25519']) writeFileSync(join(root, name), 'x');
    symlinkSync(outside, join(root, 'link.txt'));
    for (const p of [outside, join(root, 'link.txt')]) {
      await expect(prepareArgs('file_upload', { paths: [p], ref: 'r' }, [root])).rejects.toThrow(/may only read from/);
    }
    for (const name of ['.env', '.ssh/config', 'server.pem', 'id_ed25519']) {
      await expect(prepareArgs('file_upload', { paths: [join(root, name)], ref: 'r' }, [root])).rejects.toThrow(/refuses/);
    }
  });

  it('does not treat / or the home folder as an upload root', () => {
    expect(defaultUploadRoots({}, '/', '/home/u')).toEqual([]);
    expect(defaultUploadRoots({}, '/home/u', '/home/u')).toEqual([]);
    expect(defaultUploadRoots({}, '/home/u/project', '/home/u')).toEqual(['/home/u/project']);
    expect(defaultUploadRoots({ DEVIN_CHROME_EXT_UPLOAD_DIRS: '/a:/b:relative' }, '/', '/home/u')).toEqual(['/a', '/b']);
  });
});
