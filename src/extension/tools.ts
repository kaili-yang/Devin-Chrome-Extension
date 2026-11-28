import './zodConfig.js';
import * as z from 'zod';
import { CALL_BUDGET_MS, errorResult, textResult, type ContentBlock, type ToolResult } from '../shared/protocol.js';
import { extensionFileUploadShape, toolShapes, type ToolArgs, type ToolName } from '../shared/tools.js';
import { CdpManager } from './cdp.js';
import type { A11yApi, RefTarget, UploadFile } from './content/a11yCore.js';
import { watchClick } from './delivery.js';
import { hideIndicator, showIndicator, withoutIndicator } from './indicator.js';
import { MAX_FRAMES, addFrame, clearRecording, framesOf, isRecording, renderGif, startRecording, stopRecording, type Frame, type Point } from './gif.js';
import { fitSize, screenshotSize } from './image.js';
import { encodeImage, keepImage, takeImage } from './media.js';
import { redactUrl } from './redact.js';
import { listShortcuts } from './shortcuts.js';
import { parseKeys, parseModifiers } from './keys.js';
import { isApproved, requestPlan, requireApproval, siteOf } from './permissions.js';
import { ToolError, addTab, createGroup, describeTab, getGroup, groupTabs, resolveTab, sessionTabs } from './sessions.js';
import { getSettings, hasConsent, isBlocked, normalizeHost } from './settings.js';

export interface ToolContext {
  sessionId: string;
  /** Aborted when the MCP server gave up on the call: nothing further may happen. */
  signal?: AbortSignal;
  /** Epoch ms by which the call must be answered. Set by the outermost dispatch. */
  deadline?: number;
}

/** A batch does not start another action with less time than this left. */
const MIN_ACTION_MS = 10_000;

function ensureLive(ctx: ToolContext): void {
  if (ctx.signal?.aborted) throw new ToolError('The call was cancelled.');
  if (ctx.deadline !== undefined && Date.now() >= ctx.deadline) throw new ToolError('The call ran out of time.');
}

/** One tool call: also remembers which tabs it read from or acted on. */
interface CallContext extends ToolContext {
  tabs: Set<number>;
}

const cdp = new CdpManager();
cdp.onAttachChange = (tabId, attached) => void (attached ? showIndicator(tabId) : hideIndicator(tabId));
export { cdp };

/** Scale of the most recent screenshot of each tab, and the viewport width it was taken at. */
const screenshotScale = new Map<number, { cssPerPixel: number; cssWidth: number }>();

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------- helpers ----------

async function page<K extends keyof A11yApi>(tabId: number, method: K, ...args: Parameters<A11yApi[K]>): Promise<ReturnType<A11yApi[K]>> {
  try {
    await chrome.scripting.executeScript({ target: { tabId }, files: ['content/a11y.js'] });
    const [res] = await chrome.scripting.executeScript({
      target: { tabId },
      func: (m: string, a: unknown[]) => {
        const api = (globalThis as unknown as { __devinChromeExt: Record<string, (...x: unknown[]) => unknown> }).__devinChromeExt;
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

/** Start listening before triggering a navigation, or a fast page can finish before anyone hears it. */
function waitForLoad(tabId: number, targetUrl?: string, timeoutMs = 20_000): { done: Promise<boolean>; cancel(): void } {
  let finish: (ok: boolean) => void = () => {};
  const done = new Promise<boolean>((resolve) => {
    const listener = (id: number, info: chrome.tabs.OnUpdatedInfo, tab: chrome.tabs.Tab) => {
      if (id !== tabId || info.status !== 'complete') return;
      // A new tab's initial about:blank can report completion late; it is not the page we asked for.
      if (targetUrl && targetUrl !== 'about:blank' && tab.url === 'about:blank') return;
      finish(true);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    finish = (ok) => {
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(listener);
      resolve(ok);
    };
    chrome.tabs.onUpdated.addListener(listener);
  });
  return { done, cancel: () => finish(false) };
}

async function checkBlocked(url: string | undefined): Promise<void> {
  const s = await getSettings();
  const hit = isBlocked(url, s.blockedHosts);
  if (hit) throw new ToolError(`The user has blocked Devin from ${hit}. Do not try to work around this; ask the user instead.`);
}

/** Refuse destinations Devin may not use. Local files cannot be covered by the blocked-sites list. */
async function checkUrl(url: string | undefined): Promise<void> {
  if (url && /^(view-source:)?file:/i.test(url)) throw new ToolError('Devin Chrome Extension does not open local file:// pages. Serve the file over http://localhost instead.');
  await checkBlocked(url);
}

const approvalLimit = (ctx: ToolContext) => ({
  signal: ctx.signal,
  maxWaitMs: ctx.deadline === undefined ? undefined : ctx.deadline - Date.now() - MIN_ACTION_MS / 2,
});

/** checkUrl, then the user's per-site approval (which may open a window and wait). */
async function authorize(ctx: ToolContext, url: string | undefined): Promise<void> {
  await checkUrl(url);
  await requireApproval(ctx.sessionId, url, approvalLimit(ctx));
  // Approval can take a long time; never act for a caller that has gone.
  ensureLive(ctx);
}

/** Load a URL and wait for it. Returns false if it is still loading after the timeout. */
async function goTo(tabId: number, url: string): Promise<boolean> {
  // Attach first so capture and blocked-site interception cover the whole load. Some pages (new tab page) refuse.
  const attached = await cdp.ensure(tabId).then(() => true, () => false);
  const load = waitForLoad(tabId, url);
  try {
    if (!attached) {
      await chrome.tabs.update(tabId, { url });
    } else {
      // Unlike chrome.tabs.update, Page.navigate reports DNS, TLS and connection failures.
      const r = await cdp.send<{ errorText?: string; loaderId?: string }>(tabId, 'Page.navigate', { url });
      if (r.errorText) throw new ToolError(`Could not load ${url}: ${r.errorText}`);
      if (!r.loaderId) {
        // Same-document navigation (only the #fragment changed): no load event will follow.
        load.cancel();
        return true;
      }
    }
  } catch (err) {
    load.cancel();
    throw err;
  }
  return load.done;
}

/** describeTab, hiding what the agent may not see: blocked sites entirely, unapproved ones beyond the host. */
async function describeAllowed(ctx: ToolContext, tab: chrome.tabs.Tab): Promise<string> {
  const { blockedHosts } = await getSettings();
  const active = tab.active ? ' (active)' : '';
  if (isBlocked(tab.url, blockedHosts) ?? isBlocked(tab.pendingUrl, blockedHosts)) return `tabId ${tab.id}: (a site the user blocked)${active}`;
  for (const url of [tab.url, tab.pendingUrl]) {
    if (!(await isApproved(ctx.sessionId, url))) return `tabId ${tab.id}: ${siteOf(url)} (not allowed yet; using this tab will ask the user)${active}`;
  }
  return describeTab(tab);
}

/** Resolve a tab and refuse blocked sites before doing anything to it. */
async function targetTab(ctx: CallContext, tabId: number | undefined): Promise<chrome.tabs.Tab> {
  let tab = await resolveTab(ctx.sessionId, tabId);
  if (!tab.url && !tab.pendingUrl) throw new ToolError('The address of this tab cannot be read, so it cannot be checked against the user\'s site rules.');
  await authorize(ctx, tab.url);
  await authorize(ctx, tab.pendingUrl);
  // Waiting for an answer takes a while: look again at where the tab is now.
  tab = await resolveTab(ctx.sessionId, tab.id);
  await checkUrl(tab.url);
  if (!(await isApproved(ctx.sessionId, tab.url))) throw new ToolError('The tab moved to another site while waiting. Retry the call.');
  ctx.tabs.add(tab.id!);
  return tab;
}

interface LayoutMetrics {
  cssVisualViewport: { clientWidth: number; clientHeight: number; pageX: number; pageY: number };
}

async function capture(tab: chrome.tabs.Tab, scale = 1) {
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
  const image = await encodeImage(shot.data, Math.max(1, Math.round(size.width * scale)), Math.max(1, Math.round(size.height * scale)));
  return { image, size, cssWidth: clientWidth, cssHeight: clientHeight };
}

async function screenshot(tab: chrome.tabs.Tab, sessionId: string, scale = 1): Promise<ToolResult> {
  const tabId = tab.id!;
  const { image, size, cssWidth } = await capture(tab, scale);
  screenshotScale.set(tabId, { cssPerPixel: size.cssPerPixel, cssWidth });
  const imageId = keepImage(sessionId, image.data, image.mimeType);
  const scaled = scale < 1 ? ` shown at ${Math.round(scale * 100)}%; coordinates refer to the full ${size.width}x${size.height}` : '';
  return {
    content: [
      image,
      { type: 'text', text: `Screenshot of tab ${tabId} (${size.width}x${size.height}${scaled}), imageId ${imageId}: ${redactUrl(tab.url ?? '')}` },
    ],
  };
}

async function zoom(tab: chrome.tabs.Tab, region: [number, number, number, number], scale = 1): Promise<ToolResult> {
  const tabId = tab.id!;
  const s = await scaleFor(tabId);
  const [x0, y0, x1, y1] = region;
  if (x1 <= x0 || y1 <= y0) throw new ToolError('region must be [x0, y0, x1, y1] with x1 > x0 and y1 > y0.');
  const m = await cdp.send<LayoutMetrics>(tabId, 'Page.getLayoutMetrics');
  const clip = { x: m.cssVisualViewport.pageX + x0 * s, y: m.cssVisualViewport.pageY + y0 * s, width: (x1 - x0) * s, height: (y1 - y0) * s, scale: 1 };
  const shot = await cdp.send<{ data: string }>(tabId, 'Page.captureScreenshot', { format: 'png', clip, fromSurface: true, captureBeyondViewport: false });
  const out = fitSize(clip.width * 2, clip.height * 2);
  return {
    content: [
      await encodeImage(shot.data, Math.max(1, Math.round(out.width * scale)), Math.max(1, Math.round(out.height * scale))),
      { type: 'text', text: `Zoomed region [${region.join(', ')}] of tab ${tabId}. Coordinates for clicks still refer to the full screenshot.` },
    ],
  };
}

/** CSS pixels per screenshot pixel. Refuses to guess when the coordinates cannot be trusted. */
async function scaleFor(tabId: number): Promise<number> {
  const shot = screenshotScale.get(tabId);
  if (!shot) throw new ToolError('Take a screenshot of this tab before using coordinates.');
  const m = await cdp.send<LayoutMetrics>(tabId, 'Page.getLayoutMetrics');
  // Only the width is compared: Chrome's debugging banner changes the height without moving the content.
  if (Math.abs(m.cssVisualViewport.clientWidth - shot.cssWidth) > 1) {
    throw new ToolError('The viewport was resized after the last screenshot. Take a new screenshot first.');
  }
  return shot.cssPerPixel;
}

/** Point in CSS pixels for a ref or screenshot coordinate. */
async function point(tabId: number, args: { ref?: string; coordinate?: [number, number] | undefined }): Promise<{ x: number; y: number; label: string }> {
  if (args.ref) {
    const t: RefTarget = await page(tabId, 'locate', args.ref, true);
    if (!t.ok) throw new ToolError(t.error);
    return { x: t.x, y: t.y, label: `${t.description} [${args.ref}]` };
  }
  if (args.coordinate) {
    const s = await scaleFor(tabId);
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

/** Where the pointer acted, in CSS pixels, for GIF overlays. */
interface Marks {
  click?: Point;
  drag?: [Point, Point];
}

/** While gif_creator is recording, keep what the tab looks like after an action. Never fails the action. */
async function record(ctx: ToolContext, tabId: number, label: string, marks: Marks = {}): Promise<void> {
  if (!isRecording(ctx.sessionId)) return;
  try {
    const tab = await chrome.tabs.get(tabId);
    // The action may have led somewhere the agent may not see; then there is no frame.
    const { blockedHosts } = await getSettings();
    if (isBlocked(tab.url, blockedHosts) || !(await isApproved(ctx.sessionId, tab.url))) return;
    const shot = await withoutIndicator(tabId, () => capture(tab));
    const frame: Frame = { data: shot.image.data, cssWidth: shot.cssWidth, cssHeight: shot.cssHeight, label, ...marks };
    addFrame(ctx.sessionId, frame);
  } catch {
    // The page may be navigating; the next action records again.
  }
}

async function computerAction(args: ToolArgs<'computer'>, tab: chrome.tabs.Tab, sessionId: string, marks: Marks): Promise<ToolResult> {
  const tabId = tab.id!;
  const modifiers = parseModifiers(args.modifiers);
  switch (args.action) {
    case 'screenshot':
      return screenshot(tab, sessionId, args.scale);
    case 'zoom':
      if (!args.region) throw new ToolError('zoom requires region [x0, y0, x1, y1].');
      return zoom(tab, args.region, args.scale);
    case 'left_click':
    case 'right_click':
    case 'double_click':
    case 'triple_click': {
      const p = await point(tabId, args);
      const clicks = args.action === 'double_click' ? 2 : args.action === 'triple_click' ? 3 : 1;
      marks.click = { x: p.x, y: p.y };
      const received = await watchClick(tabId, p.x, p.y);
      await click(tabId, p.x, p.y, args.action === 'right_click' ? 'right' : 'left', clicks, modifiers);
      await sleep(100);
      if (!(await received())) {
        return errorResult(
          `Sent ${args.action.replace('_', ' ')} to ${p.label}, but the page did not report receiving it. ` +
            'Take a screenshot to see whether anything changed before trying again.',
        );
      }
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
      marks.drag = [a, b];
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
}

// ---------- tools ----------

type Handler<T extends ToolName> = (args: ToolArgs<T>, ctx: CallContext) => Promise<ToolResult>;

const handlers: { [K in ToolName]: Handler<K> } = {
  async tabs_context_mcp(args, ctx) {
    let groupId = await getGroup(ctx.sessionId);
    if (groupId === null && args.createIfEmpty) {
      await createGroup(ctx.sessionId);
      groupId = await getGroup(ctx.sessionId);
    }
    if (groupId === null) {
      return textResult('This session has no tab group yet. Call tabs_context_mcp with createIfEmpty: true, or navigate to a URL (a tab group is opened automatically).');
    }
    const tabs = await groupTabs(groupId);
    return textResult(`Tabs in this session's "Devin Chrome Extension" tab group (only these can be controlled):\n${(await Promise.all(tabs.map((t) => describeAllowed(ctx, t)))).join('\n')}`);
  },

  async tabs_create_mcp(args, ctx) {
    const url = args.url ? normalizeUrl(args.url) : undefined;
    if (url) await authorize(ctx, url);
    // Open blank first, then navigate, so the load is observed from its start.
    const tab = await addTab(ctx.sessionId);
    const ok = url ? await goTo(tab.id!, url) : true;
    return textResult(`Created ${await describeAllowed(ctx, await chrome.tabs.get(tab.id!))}${ok ? '' : ' (page still loading after 20s)'}`);
  },

  async tabs_close_mcp(args, ctx) {
    const tab = await resolveTab(ctx.sessionId, args.tabId);
    await chrome.tabs.remove(tab.id!);
    return textResult(`Closed tab ${tab.id}.`);
  },

  async navigate(args, ctx) {
    if ((args.url === 'back' || args.url === 'forward') && args.tabId === undefined) throw new ToolError(`tabId is required for ${args.url}.`);
    const tab = await resolveTab(ctx.sessionId, args.tabId, true);
    const tabId = tab.id!;
    let ok: boolean;
    if (args.url === 'back' || args.url === 'forward') {
      // chrome.tabs.goBack and Page.navigateToHistoryEntry skip entries created without a user gesture
      // (Chrome's history manipulation intervention), i.e. every page the agent opened. history.back()
      // from the page itself is not affected.
      await checkUrl(tab.url);
      const h = await cdp.send<{ currentIndex: number; entries: Array<{ id: number; url: string }> }>(tabId, 'Page.getNavigationHistory');
      const entry = h.entries[h.currentIndex + (args.url === 'back' ? -1 : 1)];
      if (!entry) throw new ToolError(`There is no ${args.url === 'back' ? 'previous' : 'next'} page in this tab's history.`);
      await authorize(ctx, entry.url);
      const load = waitForLoad(tabId);
      await cdp.send(tabId, 'Runtime.evaluate', { expression: `history.${args.url}()`, userGesture: true });
      ok = await load.done;
    } else {
      const url = normalizeUrl(args.url);
      await authorize(ctx, url);
      ok = await goTo(tabId, url);
    }
    await record(ctx, tabId, `navigate ${args.url}`.slice(0, 80));
    if (/^https?:/.test((await chrome.tabs.get(tabId)).url ?? '')) await cdp.ensure(tabId).catch(() => {});
    const now = await describeAllowed(ctx, await chrome.tabs.get(tabId));
    return textResult(`${ok ? 'Navigated' : 'Navigation started (page still loading after 20s)'}: ${now}`);
  },

  async computer(args, ctx) {
    const tab = await targetTab(ctx, args.tabId);
    // Typing and waiting do not care about the bar, and the user may want to press Stop meanwhile.
    const quiet = args.action === 'wait' || args.action === 'type' || args.action === 'key';
    const marks: Marks = {};
    const run = () => computerAction(args, tab, ctx.sessionId, marks);
    const result = quiet ? await run() : await withoutIndicator(tab.id!, run);
    if (args.action !== 'wait' && args.action !== 'zoom') await record(ctx, tab.id!, args.action.replaceAll('_', ' '), marks);
    return result;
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
    let entries = cdp.consoleFor(tabId, tab.url);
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
    let entries = cdp.networkFor(tabId, tab.url);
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

  async upload_image(args, ctx) {
    if (!args.ref === !args.coordinate) throw new ToolError('Provide exactly one of ref or coordinate.');
    const image = takeImage(ctx.sessionId, args.imageId);
    if (!image) throw new ToolError(`There is no recent screenshot with id ${args.imageId}. Take a new screenshot and use its imageId.`);
    const tab = await targetTab(ctx, args.tabId);
    const tabId = tab.id!;
    const files = [{ name: args.filename ?? 'image.jpg', mimeType: image.mimeType, data: image.data }];
    if (args.ref) {
      const r = await page(tabId, 'setFiles', args.ref, files);
      return textResult(r.message, !r.ok);
    }
    const p = await point(tabId, { coordinate: args.coordinate });
    const r = await page(tabId, 'dropFiles', p.x, p.y, files);
    return textResult(r.message, !r.ok);
  },

  async gif_creator(args, ctx) {
    const tab = await targetTab(ctx, args.tabId);
    switch (args.action) {
      case 'start_recording':
        startRecording(ctx.sessionId);
        await record(ctx, tab.id!, 'start');
        return textResult(`Recording. The last ${MAX_FRAMES} frames are kept; take a screenshot to add one.`);
      case 'stop_recording':
        return textResult(`Stopped recording with ${stopRecording(ctx.sessionId)} frame(s). Use export with download: true to save the GIF.`);
      case 'clear':
        clearRecording(ctx.sessionId);
        return textResult('Cleared the recording.');
      case 'export': {
        if (!args.download) throw new ToolError('export requires download: true.');
        if (!framesOf(ctx.sessionId).length) throw new ToolError('Nothing was recorded.');
        const gif = await renderGif(ctx.sessionId, args.options ?? {});
        // The MCP server saves GIF blocks to a file instead of passing them to the model.
        return {
          content: [
            { type: 'image', data: gif.data, mimeType: 'image/gif' },
            { type: 'text', text: `GIF with ${gif.frames} frame(s), ${gif.width}x${gif.height}.` },
          ],
        };
      }
    }
  },

  async update_plan(args, ctx) {
    const domains = [...new Set(args.domains.map(normalizeHost).filter((d): d is string => d !== null))];
    if (!domains.length) throw new ToolError('None of the domains is a valid host name.');
    for (const domain of domains) await checkBlocked(`https://${domain}/`);
    await requestPlan(ctx.sessionId, domains, args.approach, approvalLimit(ctx));
    ensureLive(ctx);
    return textResult(`The user approved the plan. These sites are allowed for this session: ${domains.join(', ')}.`);
  },

  async shortcuts_list() {
    const all = await listShortcuts();
    if (!all.length) return textResult('The user has not saved any shortcuts. They can add them in the extension options page.');
    return textResult(all.map((s) => `${s.command} (shortcutId ${s.id}): ${s.prompt.split('\n')[0]!.slice(0, 100)}`).join('\n'));
  },

  async shortcuts_execute(args) {
    const found = (await listShortcuts()).find((s) => s.id === args.shortcutId || s.command === args.command?.replace(/^\/+/, ''));
    if (!found) throw new ToolError('No such shortcut. Call shortcuts_list to see them.');
    return textResult(`The user saved these instructions as the shortcut "${found.command}". Carry them out now with the browser tools:\n\n${found.prompt}`);
  },

  // Answered by the MCP server before they could reach the extension.
  async list_connected_browsers() {
    throw new ToolError('list_connected_browsers is handled by the MCP server.');
  },
  async select_browser() {
    throw new ToolError('select_browser is handled by the MCP server.');
  },
  async switch_browser() {
    throw new ToolError('switch_browser is handled by the MCP server.');
  },

  async browser_batch(args, ctx) {
    const content: ContentBlock[] = [];
    for (const [i, action] of args.actions.entries()) {
      if (action.name === 'browser_batch') return { content: [...content, { type: 'text', text: `[${i + 1}] browser_batch cannot be nested.` }], isError: true };
      if (ctx.signal?.aborted || (ctx.deadline ?? Infinity) - Date.now() < MIN_ACTION_MS) {
        return {
          content: [...content, { type: 'text', text: `Stopped before action ${i + 1} of ${args.actions.length} (${ctx.signal?.aborted ? 'cancelled' : 'not enough time left'}). Actions 1-${i} were run; do not repeat them.` }],
          isError: true,
        };
      }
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
  if (!hasConsent(settings)) return errorResult('The user has not accepted the data use notice of Devin Chrome Extension yet. Ask them to open the extension and review it.');
  if (settings.paused) return errorResult('The user has paused Devin Chrome Extension. Ask the user to resume it from the extension popup.');
  const parsed = schemas[tool as ToolName].safeParse(rawArgs ?? {});
  if (!parsed.success) return errorResult(`Invalid arguments for ${tool}: ${parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ')}`);
  if (tool === 'javascript_tool' && !settings.allowJavaScript) {
    return errorResult('javascript_tool is turned off. Use the other tools, or ask the user to enable "Allow JavaScript" in the Devin Chrome Extension popup.');
  }
  await cdp.applyPolicy(settings);
  if (ctx.signal?.aborted) return errorResult('The call was cancelled.');
  const call: CallContext = { ...ctx, deadline: ctx.deadline ?? Date.now() + CALL_BUDGET_MS, tabs: new Set() };
  let result: ToolResult;
  try {
    result = await (handlers[tool as ToolName] as Handler<ToolName>)(parsed.data as never, call);
    if (returnsPageData(tool, parsed.data as Record<string, unknown>)) await recheck(call);
  } catch (err) {
    result = errorResult(err instanceof ToolError ? err.message : `${tool} failed: ${(err as Error).message ?? String(err)}`);
  }
  return withNotices(result, ctx);
}

function returnsPageData(tool: string, args: Record<string, unknown>): boolean {
  if (tool === 'computer') return args.action === 'screenshot' || args.action === 'zoom';
  return ['read_page', 'find', 'get_page_text', 'read_console_messages', 'read_network_requests', 'javascript_tool'].includes(tool);
}

/** A page can move while it is being read; withhold the result if it ended up somewhere off limits. */
async function recheck(call: CallContext): Promise<void> {
  const { blockedHosts } = await getSettings();
  for (const tabId of call.tabs) {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab) continue;
    for (const url of [tab.url, tab.pendingUrl]) {
      if (isBlocked(url, blockedHosts) || !(await isApproved(call.sessionId, url))) {
        throw new ToolError('Result withheld: the tab moved to a site Devin may not use while it was being read.');
      }
    }
  }
}

/** Append dialogs and blocked requests seen in this session's tabs, so they never pass silently. */
async function withNotices(result: ToolResult, ctx: ToolContext): Promise<ToolResult> {
  const notes: string[] = [];
  for (const t of await sessionTabs(ctx.sessionId).catch(() => [])) {
    for (const n of cdp.takeNotices(t.id!)) notes.push(`Note (tab ${t.id}): ${n}`);
  }
  if (!notes.length) return result;
  return { ...result, content: [...result.content, { type: 'text', text: notes.join('\n') }] };
}
