import { z } from 'zod';
import { errorResult, textResult, type ContentBlock, type ToolResult } from '../shared/protocol.js';
import { extensionFileUploadShape, toolShapes, type ToolArgs, type ToolName } from '../shared/tools.js';
import { CdpManager } from './cdp.js';
import type { A11yApi, RefTarget, UploadFile } from './content/a11yCore.js';
import { MAX_BASE64_CHARS, fitSize, screenshotSize } from './image.js';
import { parseKeys, parseModifiers } from './keys.js';
import { ToolError, addTab, createGroup, describeTab, getGroup, groupTabs, resolveTab } from './sessions.js';
import { getSettings, isBlocked } from './settings.js';

export interface ToolContext {
  sessionId: string;
}

const cdp = new CdpManager();
export { cdp };

/** CSS pixels per screenshot pixel, per tab, from the most recent screenshot. */
const screenshotScale = new Map<number, number>();

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------- helpers ----------

async function page<K extends keyof A11yApi>(tabId: number, method: K, ...args: Parameters<A11yApi[K]>): Promise<ReturnType<A11yApi[K]>> {
  try {
    await chrome.scripting.executeScript({ target: { tabId }, files: ['content/a11y.js'] });
    const [res] = await chrome.scripting.executeScript({
      target: { tabId },
      func: (m: string, a: unknown[]) => {
        const api = (globalThis as unknown as { __devinChrome: Record<string, (...x: unknown[]) => unknown> }).__devinChrome;
        return api[m]!(...a);
      },
      args: [method, args as unknown[]],
    });
    return res?.result as ReturnType<A11yApi[K]>;
  } catch (err) {
    const msg = (err as Error).message;
    if (/Cannot access|cannot be scripted|chrome:\/\/|Missing host permission/i.test(msg)) {
      throw new ToolError(`This page cannot be read or controlled by extensions (${msg}). Navigate to a regular http(s) page.`);
    }
    throw err;
  }
}

function normalizeUrl(url: string): string {
  const u = url.trim();
  if (/^(https?|file|about|data|chrome|edge|brave):/i.test(u)) return u;
  if (/^localhost(:\d+)?(\/|$)/i.test(u) || /^\d{1,3}(\.\d{1,3}){3}(:\d+)?(\/|$)/.test(u)) return `http://${u}`;
  return `https://${u}`;
}

function waitForLoad(tabId: number, timeoutMs = 20_000): Promise<boolean> {
  return new Promise((resolve) => {
    const done = (ok: boolean) => {
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(listener);
      resolve(ok);
    };
    const listener = (id: number, info: chrome.tabs.OnUpdatedInfo) => {
      if (id === tabId && info.status === 'complete') done(true);
    };
    const timer = setTimeout(() => done(false), timeoutMs);
    chrome.tabs.onUpdated.addListener(listener);
  });
}

async function checkBlocked(url: string | undefined): Promise<void> {
  const s = await getSettings();
  const hit = isBlocked(url, s.blockedHosts);
  if (hit) throw new ToolError(`The user has blocked Devin from ${hit}. Do not try to work around this; ask the user instead.`);
}

/** Resolve a tab and refuse blocked sites before doing anything to it. */
async function targetTab(ctx: ToolContext, tabId: number | undefined): Promise<chrome.tabs.Tab> {
  const tab = await resolveTab(ctx.sessionId, tabId);
  await checkBlocked(tab.url);
  return tab;
}

async function blobToBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

async function encodeImage(base64Png: string, width: number, height: number): Promise<ContentBlock> {
  const bytes = Uint8Array.from(atob(base64Png), (c) => c.charCodeAt(0));
  const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
  const canvas = new OffscreenCanvas(width, height);
  const g = canvas.getContext('2d')!;
  g.imageSmoothingQuality = 'high';
  g.drawImage(bitmap, 0, 0, width, height);
  bitmap.close();
  for (let q = 0.8; ; q -= 0.1) {
    const data = await blobToBase64(await canvas.convertToBlob({ type: 'image/jpeg', quality: q }));
    if (data.length <= MAX_BASE64_CHARS || q <= 0.3) return { type: 'image', data, mimeType: 'image/jpeg' };
  }
}

interface LayoutMetrics {
  cssVisualViewport: { clientWidth: number; clientHeight: number; pageX: number; pageY: number };
}

async function screenshot(tab: chrome.tabs.Tab): Promise<ToolResult> {
  const tabId = tab.id!;
  // Hidden tabs are not painted, so bring the tab to the front of its window first.
  if (!tab.active) {
    await chrome.tabs.update(tabId, { active: true });
    await sleep(150);
  }
  const m = await cdp.send<LayoutMetrics>(tabId, 'Page.getLayoutMetrics');
  const { clientWidth, clientHeight } = m.cssVisualViewport;
  const size = screenshotSize(clientWidth, clientHeight);
  const shot = await cdp.send<{ data: string }>(tabId, 'Page.captureScreenshot', { format: 'png', fromSurface: true });
  const image = await encodeImage(shot.data, size.width, size.height);
  screenshotScale.set(tabId, size.cssPerPixel);
  return {
    content: [
      image,
      { type: 'text', text: `Screenshot of tab ${tabId} (${size.width}x${size.height}): ${tab.url}` },
    ],
  };
}

async function zoom(tab: chrome.tabs.Tab, region: [number, number, number, number]): Promise<ToolResult> {
  const tabId = tab.id!;
  const s = screenshotScale.get(tabId) ?? 1;
  const [x0, y0, x1, y1] = region;
  if (x1 <= x0 || y1 <= y0) throw new ToolError('region must be [x0, y0, x1, y1] with x1 > x0 and y1 > y0.');
  const m = await cdp.send<LayoutMetrics>(tabId, 'Page.getLayoutMetrics');
  const clip = { x: m.cssVisualViewport.pageX + x0 * s, y: m.cssVisualViewport.pageY + y0 * s, width: (x1 - x0) * s, height: (y1 - y0) * s, scale: 1 };
  const shot = await cdp.send<{ data: string }>(tabId, 'Page.captureScreenshot', { format: 'png', clip, fromSurface: true, captureBeyondViewport: false });
  const out = fitSize(clip.width * 2, clip.height * 2);
  return {
    content: [
      await encodeImage(shot.data, out.width, out.height),
      { type: 'text', text: `Zoomed region [${region.join(', ')}] of tab ${tabId}. Coordinates for clicks still refer to the full screenshot.` },
    ],
  };
}

/** Point in CSS pixels for a ref or screenshot coordinate. */
async function point(tabId: number, args: { ref?: string; coordinate?: [number, number] | undefined }): Promise<{ x: number; y: number; label: string }> {
  if (args.ref) {
    const t: RefTarget = await page(tabId, 'locate', args.ref, true);
    if (!t.ok) throw new ToolError(t.error);
    return { x: t.x, y: t.y, label: `${t.description} [${args.ref}]` };
  }
  if (args.coordinate) {
    const s = screenshotScale.get(tabId) ?? 1;
    return { x: args.coordinate[0] * s, y: args.coordinate[1] * s, label: `(${args.coordinate[0]}, ${args.coordinate[1]})` };
  }
  throw new ToolError('Provide either ref or coordinate.');
}

async function mouse(tabId: number, type: string, x: number, y: number, extra: Record<string, unknown> = {}) {
  await cdp.send(tabId, 'Input.dispatchMouseEvent', { type, x, y, ...extra });
}

async function click(tabId: number, x: number, y: number, button: 'left' | 'right', clicks: number, modifiers: number) {
  await mouse(tabId, 'mouseMoved', x, y, { modifiers });
  for (let i = 1; i <= clicks; i++) {
    await mouse(tabId, 'mousePressed', x, y, { button, clickCount: i, modifiers, buttons: button === 'left' ? 1 : 2 });
    await mouse(tabId, 'mouseReleased', x, y, { button, clickCount: i, modifiers });
  }
}

// ---------- tools ----------

type Handler<T extends ToolName> = (args: ToolArgs<T>, ctx: ToolContext) => Promise<ToolResult>;

const handlers: { [K in ToolName]: Handler<K> } = {
  async tabs_context(args, ctx) {
    let groupId = await getGroup(ctx.sessionId);
    if (groupId === null && args.createIfEmpty) {
      await createGroup(ctx.sessionId);
      groupId = await getGroup(ctx.sessionId);
    }
    if (groupId === null) {
      return textResult('This session has no tab group yet. Call tabs_context with createIfEmpty: true, or navigate to a URL (a tab group is opened automatically).');
    }
    const tabs = await groupTabs(groupId);
    return textResult(`Tabs in this session's "Devin" tab group (only these can be controlled):\n${tabs.map(describeTab).join('\n')}`);
  },

  async tabs_create(args, ctx) {
    if (args.url) await checkBlocked(normalizeUrl(args.url));
    const tab = await addTab(ctx.sessionId, args.url ? normalizeUrl(args.url) : undefined);
    if (args.url) await waitForLoad(tab.id!);
    return textResult(`Created ${describeTab(await chrome.tabs.get(tab.id!))}`);
  },

  async tabs_close(args, ctx) {
    const tab = await resolveTab(ctx.sessionId, args.tabId);
    await chrome.tabs.remove(tab.id!);
    return textResult(`Closed tab ${tab.id}.`);
  },

  async navigate(args, ctx) {
    const tab = await resolveTab(ctx.sessionId, args.tabId, true);
    const tabId = tab.id!;
    const loaded = waitForLoad(tabId);
    if (args.url === 'back' || args.url === 'forward') {
      // chrome.tabs.goBack and Page.navigateToHistoryEntry skip entries created without a user gesture
      // (Chrome's history manipulation intervention), i.e. every page the agent opened. history.back()
      // from the page itself is not affected.
      const h = await cdp.send<{ currentIndex: number; entries: Array<{ id: number }> }>(tabId, 'Page.getNavigationHistory');
      if (!h.entries[h.currentIndex + (args.url === 'back' ? -1 : 1)]) {
        throw new ToolError(`There is no ${args.url === 'back' ? 'previous' : 'next'} page in this tab's history.`);
      }
      await cdp.send(tabId, 'Runtime.evaluate', { expression: `history.${args.url}()`, userGesture: true });
    } else {
      const url = normalizeUrl(args.url);
      await checkBlocked(url);
      // Attach before navigating so console/network capture includes the new page's load.
      if (/^https?:/.test(tab.url ?? '') || tab.url === 'about:blank') await cdp.ensure(tabId).catch(() => {});
      await chrome.tabs.update(tabId, { url });
    }
    const ok = await loaded;
    const now = await chrome.tabs.get(tabId);
    if (/^https?:/.test(now.url ?? '')) await cdp.ensure(tabId).catch(() => {});
    return textResult(`${ok ? 'Navigated' : 'Navigation started (page still loading after 20s)'}: ${describeTab(now)}`);
  },

  async computer(args, ctx) {
    const tab = await targetTab(ctx, args.tabId);
    const tabId = tab.id!;
    const modifiers = parseModifiers(args.modifiers);
    switch (args.action) {
      case 'screenshot':
        return screenshot(tab);
      case 'zoom':
        if (!args.region) throw new ToolError('zoom requires region [x0, y0, x1, y1].');
        return zoom(tab, args.region);
      case 'left_click':
      case 'right_click':
      case 'double_click':
      case 'triple_click': {
        const p = await point(tabId, args);
        const clicks = args.action === 'double_click' ? 2 : args.action === 'triple_click' ? 3 : 1;
        await click(tabId, p.x, p.y, args.action === 'right_click' ? 'right' : 'left', clicks, modifiers);
        await sleep(100);
        return textResult(`${args.action.replace('_', ' ')} on ${p.label}.`);
      }
      case 'hover': {
        const p = await point(tabId, args);
        await mouse(tabId, 'mouseMoved', p.x, p.y, { modifiers });
        return textResult(`Hovering over ${p.label}.`);
      }
      case 'left_click_drag': {
        if (!args.start_coordinate || !args.coordinate) throw new ToolError('left_click_drag requires start_coordinate and coordinate.');
        const a = await point(tabId, { coordinate: args.start_coordinate });
        const b = await point(tabId, { coordinate: args.coordinate });
        await mouse(tabId, 'mouseMoved', a.x, a.y);
        await mouse(tabId, 'mousePressed', a.x, a.y, { button: 'left', clickCount: 1, buttons: 1 });
        for (let i = 1; i <= 10; i++) await mouse(tabId, 'mouseMoved', a.x + ((b.x - a.x) * i) / 10, a.y + ((b.y - a.y) * i) / 10, { buttons: 1 });
        await mouse(tabId, 'mouseReleased', b.x, b.y, { button: 'left', clickCount: 1 });
        return textResult(`Dragged from ${a.label} to ${b.label}.`);
      }
      case 'type':
        if (args.text === undefined) throw new ToolError('type requires text.');
        await cdp.send(tabId, 'Input.insertText', { text: args.text });
        return textResult(`Typed ${args.text.length} characters.`);
      case 'key': {
        if (!args.text) throw new ToolError('key requires text, e.g. "Enter" or "ctrl+a".');
        let events;
        try {
          events = parseKeys(args.text);
        } catch (err) {
          throw new ToolError((err as Error).message);
        }
        for (let r = 0; r < (args.repeat ?? 1); r++) {
          for (const e of events) {
            await cdp.send(tabId, 'Input.dispatchKeyEvent', { ...e, type: e.text ? 'keyDown' : 'rawKeyDown' });
            await cdp.send(tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', key: e.key, code: e.code, windowsVirtualKeyCode: e.windowsVirtualKeyCode, modifiers: e.modifiers });
          }
        }
        return textResult(`Pressed ${args.text}${args.repeat && args.repeat > 1 ? ` ×${args.repeat}` : ''}.`);
      }
      case 'scroll': {
        const vp = await page(tabId, 'viewport');
        const p = args.ref || args.coordinate ? await point(tabId, args) : { x: vp.width / 2, y: vp.height / 2, label: 'page center' };
        const amount = (args.scroll_amount ?? 3) * 100;
        const dir = args.scroll_direction ?? 'down';
        const deltaX = dir === 'left' ? -amount : dir === 'right' ? amount : 0;
        const deltaY = dir === 'up' ? -amount : dir === 'down' ? amount : 0;
        await mouse(tabId, 'mouseWheel', p.x, p.y, { deltaX, deltaY, modifiers });
        await sleep(200);
        const after = await page(tabId, 'viewport');
        return textResult(`Scrolled ${dir} at ${p.label}. Scroll position is now ${Math.round(after.scrollX)},${Math.round(after.scrollY)}.`);
      }
      case 'scroll_to': {
        if (!args.ref) throw new ToolError('scroll_to requires ref.');
        const t = await page(tabId, 'locate', args.ref, true);
        if (!t.ok) throw new ToolError(t.error);
        return textResult(`Scrolled ${t.description} [${args.ref}] into view.`);
      }
      case 'wait':
        await sleep(Math.min(args.duration ?? 1, 10) * 1000);
        return textResult(`Waited ${Math.min(args.duration ?? 1, 10)}s.`);
    }
  },

  async form_input(args, ctx) {
    const tab = await targetTab(ctx, args.tabId);
    const r = await page(tab.id!, 'formInput', args.ref, args.value);
    return textResult(r.message, !r.ok);
  },

  async file_upload(rawArgs, ctx) {
    // The MCP server replaces `paths` with inline `files`.
    const args = rawArgs as unknown as { ref: string; tabId?: number; files: UploadFile[] };
    const tab = await targetTab(ctx, args.tabId);
    const r = await page(tab.id!, 'setFiles', args.ref, args.files);
    return textResult(r.message, !r.ok);
  },

  async read_page(args, ctx) {
    const tab = await targetTab(ctx, args.tabId);
    const opts: Parameters<A11yApi['readPage']>[0] = {};
    if (args.filter) opts.filter = args.filter;
    if (args.depth) opts.depth = args.depth;
    if (args.ref_id) opts.refId = args.ref_id;
    if (args.max_chars) opts.maxChars = args.max_chars;
    return textResult(`tabId ${tab.id}\n${await page(tab.id!, 'readPage', opts)}`);
  },

  async find(args, ctx) {
    const tab = await targetTab(ctx, args.tabId);
    return textResult(await page(tab.id!, 'find', args.query));
  },

  async get_page_text(args, ctx) {
    const tab = await targetTab(ctx, args.tabId);
    return textResult(await page(tab.id!, 'pageText', args.max_chars ?? 50_000));
  },

  async read_console_messages(args, ctx) {
    const tab = await targetTab(ctx, args.tabId);
    const tabId = tab.id!;
    await cdp.ensure(tabId);
    // Give Runtime.enable's replay of earlier messages a moment to arrive.
    await sleep(50);
    let entries = cdp.console.get(tabId) ?? [];
    if (args.onlyErrors) entries = entries.filter((e) => e.level === 'error');
    if (args.pattern) {
      const re = new RegExp(args.pattern, 'i');
      entries = entries.filter((e) => re.test(e.text));
    }
    const shown = entries.slice(-(args.limit ?? 100));
    if (args.clear) cdp.console.set(tabId, []);
    const lines = shown.map((e) => `[${e.level}] ${e.text}${e.source ? `  (${e.source})` : ''}`);
    return textResult(lines.length ? `${lines.length} message(s):\n${lines.join('\n')}` : 'No console messages.');
  },

  async read_network_requests(args, ctx) {
    const tab = await targetTab(ctx, args.tabId);
    const tabId = tab.id!;
    const fresh = !cdp.network.has(tabId);
    await cdp.ensure(tabId);
    let entries = [...(cdp.network.get(tabId)?.values() ?? [])];
    if (args.urlPattern) {
      let re: RegExp | null = null;
      try {
        re = new RegExp(args.urlPattern, 'i');
      } catch {}
      entries = entries.filter((e) => (re ? re.test(e.url) : e.url.includes(args.urlPattern!)));
    }
    const shown = entries.slice(-(args.limit ?? 100));
    if (args.clear) cdp.network.set(tabId, new Map());
    const lines = shown.map((e) => `${e.method} ${e.url} → ${e.error ?? e.status ?? 'pending'}${e.type ? ` [${e.type}]` : ''}${e.mimeType ? ` ${e.mimeType}` : ''}`);
    const note = fresh ? '\nMonitoring just started for this tab; reload the page to capture requests from page load.' : '';
    return textResult((lines.length ? `${lines.length} request(s):\n${lines.join('\n')}` : 'No network requests captured.') + note);
  },

  async javascript_tool(args, ctx) {
    const tab = await targetTab(ctx, args.tabId);
    const r = await cdp.send<{ result: { type: string; value?: unknown; description?: string; unserializableValue?: string }; exceptionDetails?: { text: string; exception?: { description?: string } } }>(
      tab.id!,
      'Runtime.evaluate',
      { expression: args.text, replMode: true, awaitPromise: true, returnByValue: true, userGesture: true, timeout: 30_000 },
    );
    if (r.exceptionDetails) return errorResult(`JavaScript error: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
    const v = r.result;
    let out: string;
    if (v.type === 'undefined') out = 'undefined';
    else if ('value' in v) out = typeof v.value === 'string' ? v.value : JSON.stringify(v.value, null, 2);
    else out = v.unserializableValue ?? v.description ?? v.type;
    if (out.length > 50_000) out = `${out.slice(0, 50_000)}\n… truncated (${out.length} chars)`;
    return textResult(out);
  },

  async resize_window(args, ctx) {
    const tab = await resolveTab(ctx.sessionId, args.tabId);
    await chrome.windows.update(tab.windowId, { width: args.width, height: args.height, state: 'normal' });
    return textResult(`Resized window of tab ${tab.id} to ${args.width}x${args.height}.`);
  },

  async browser_batch(args, ctx) {
    const content: ContentBlock[] = [];
    for (const [i, action] of args.actions.entries()) {
      if (action.name === 'browser_batch') return { content: [...content, { type: 'text', text: `[${i + 1}] browser_batch cannot be nested.` }], isError: true };
      const r = await dispatch(action.name, action.input, ctx);
      for (const block of r.content) content.push(block.type === 'text' ? { type: 'text', text: `[${i + 1}] ${action.name}: ${block.text}` } : block);
      if (r.isError) return { content: [...content, { type: 'text', text: `Stopped at action ${i + 1} of ${args.actions.length}.` }], isError: true };
    }
    return { content };
  },
};

const schemas = Object.fromEntries(
  Object.entries(toolShapes).map(([name, shape]) => [name, z.object(name === 'file_upload' ? extensionFileUploadShape : shape)]),
) as unknown as Record<ToolName, z.ZodType>;

export async function dispatch(tool: string, rawArgs: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
  if (!(tool in handlers)) return errorResult(`Unknown tool: ${tool}`);
  const settings = await getSettings();
  if (settings.paused) return errorResult('The user has paused Devin for Chrome. Ask the user to resume it from the extension popup.');
  const parsed = schemas[tool as ToolName].safeParse(rawArgs ?? {});
  if (!parsed.success) return errorResult(`Invalid arguments for ${tool}: ${parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ')}`);
  try {
    return await (handlers[tool as ToolName] as Handler<ToolName>)(parsed.data as never, ctx);
  } catch (err) {
    return errorResult(err instanceof ToolError ? err.message : `${tool} failed: ${(err as Error).message ?? String(err)}`);
  }
}
