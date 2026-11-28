/**
 * Per-site approval. In "ask" mode the first use of a site in a session opens a small window where the
 * user decides. Anything other than an explicit "allow" (deny, closing the window, no answer, pausing)
 * refuses. This limits how far a prompt-injected agent can wander through the user's logged-in sites.
 */

import { ToolError } from './errors.js';
import { getSettings, normalizeHost, saveSettings, type Settings } from './settings.js';

/** Shorter than the bridge's 120 s call timeout, so the agent gets a real answer. */
export const APPROVAL_TIMEOUT_MS = 90_000;
/** Less than this is not enough for a person to read the window and answer. */
const MIN_WAIT_MS = 8_000;

export type Decision = 'session' | 'always' | 'deny';
type Outcome = Decision | 'timeout' | 'cancelled';

interface Pending {
  id: string;
  sessionId: string;
  /** The site, or a key identifying a plan. */
  host: string;
  plan?: { domains: string[]; approach: string[] };
  windowId?: number;
  outcome: Promise<Outcome>;
  settle(o: Outcome): void;
}

interface SessionSites {
  allowed: string[];
  /** Remembered so that a page cannot make the agent ask again and again. */
  denied: string[];
}

const STORAGE_KEY = 'sessionSites';
const pending = new Map<string, Pending>();

/** The host that needs approval to use `url`, or null for pages that belong to no site. */
export function siteOf(url: string | undefined): string | null {
  if (!url) return null;
  try {
    let u = new URL(url);
    if (u.protocol === 'blob:' || u.protocol === 'view-source:') u = new URL(u.pathname);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return u.hostname.toLowerCase().replace(/\.+$/, '') || null;
  } catch {
    return null;
  }
}

/** The user's own development servers do not need approval. */
export function isLocalSite(host: string): boolean {
  return host === 'localhost' || host.endsWith('.localhost') || host === '127.0.0.1' || host === '[::1]';
}

async function loadSites(): Promise<Record<string, SessionSites>> {
  const data = await chrome.storage.session.get(STORAGE_KEY);
  return (data[STORAGE_KEY] as Record<string, SessionSites> | undefined) ?? {};
}

async function remember(sessionId: string, list: keyof SessionSites, host: string): Promise<void> {
  const all = await loadSites();
  const mine = (all[sessionId] ??= { allowed: [], denied: [] });
  if (!mine[list].includes(host)) mine[list].push(host);
  await chrome.storage.session.set({ [STORAGE_KEY]: all });
}

function alwaysAllowed(host: string, settings: Settings): boolean {
  // Exact host only: approving example.com does not approve mail.example.com.
  return settings.siteAccess === 'all' || isLocalSite(host) || settings.allowedHosts.some((h) => normalizeHost(h) === host);
}

/** Whether `url` may be used right now, without asking. */
export async function isApproved(sessionId: string, url: string | undefined): Promise<boolean> {
  const host = siteOf(url);
  if (!host || alwaysAllowed(host, await getSettings())) return true;
  return (await loadSites())[sessionId]?.allowed.includes(host) ?? false;
}

function openRequest(sessionId: string, host: string, plan?: Pending['plan']): Pending {
  const id = crypto.randomUUID();
  let settle: (o: Outcome) => void = () => {};
  const outcome = new Promise<Outcome>((resolve) => {
    const timer = setTimeout(() => settle('timeout'), APPROVAL_TIMEOUT_MS);
    settle = (o) => {
      if (!pending.delete(id)) return;
      clearTimeout(timer);
      if (request.windowId !== undefined) void chrome.windows.remove(request.windowId).catch(() => {});
      resolve(o);
    };
  });
  const request: Pending = { id, sessionId, host, plan, outcome, settle: (o) => settle(o) };
  pending.set(id, request);
  void chrome.windows
    .create({ url: chrome.runtime.getURL(`approve.html?id=${id}`), type: 'popup', width: 420, height: plan ? 560 : 400, focused: true })
    .then((w) => {
      if (!w?.id) return;
      request.windowId = w.id;
      // Settled while the window was still opening.
      if (!pending.has(id)) void chrome.windows.remove(w.id).catch(() => {});
    })
    .catch(() => request.settle('cancelled'));
  return request;
}

/** Wait for the answer, but give up when the caller can no longer be answered. */
async function waitFor(request: Pending, waitMs: number, signal?: AbortSignal): Promise<Outcome> {
  const timer = setTimeout(() => request.settle('timeout'), waitMs);
  const cancel = () => request.settle('cancelled');
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    return await request.outcome;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', cancel);
  }
}

/** Ask the user to approve a plan; approving allows all of its sites for this session. */
export async function requestPlan(
  sessionId: string,
  domains: string[],
  approach: string[],
  limit: { maxWaitMs?: number; signal?: AbortSignal } = {},
): Promise<void> {
  const waitMs = Math.min(APPROVAL_TIMEOUT_MS, limit.maxWaitMs ?? APPROVAL_TIMEOUT_MS);
  if (limit.signal?.aborted || waitMs < MIN_WAIT_MS) throw new ToolError('There is not enough time left in this call to ask the user.');
  const request = openRequest(sessionId, `plan:${crypto.randomUUID()}`, { domains, approach });
  const outcome = await waitFor(request, waitMs, limit.signal);
  if (outcome === 'deny') throw new ToolError('The user did not approve this plan. Ask them what they want changed before going on.');
  if (outcome === 'timeout') throw new ToolError('Nobody answered the plan approval window. Ask the user to watch for it, then retry.');
  if (outcome === 'cancelled') throw new ToolError('The plan approval was cancelled.');
}

/** Resolve once the session may use `url`, asking the user if needed; throw otherwise. */
export async function requireApproval(
  sessionId: string,
  url: string | undefined,
  limit: { maxWaitMs?: number; signal?: AbortSignal } = {},
): Promise<void> {
  if (await isApproved(sessionId, url)) return;
  const host = siteOf(url)!;
  const refused = `The user has not allowed Devin to use ${host}. Do not try to work around this; ask the user instead.`;
  if ((await loadSites())[sessionId]?.denied.includes(host)) throw new ToolError(refused);
  const waitMs = Math.min(APPROVAL_TIMEOUT_MS, limit.maxWaitMs ?? APPROVAL_TIMEOUT_MS);
  if (limit.signal?.aborted || waitMs < MIN_WAIT_MS) {
    throw new ToolError(`There is not enough time left in this call to ask the user about ${host}. Retry it as a call of its own.`);
  }
  const request = [...pending.values()].find((p) => p.sessionId === sessionId && p.host === host) ?? openRequest(sessionId, host);
  const outcome = await waitFor(request, waitMs, limit.signal);
  if (outcome === 'session' || outcome === 'always') return;
  if (outcome === 'deny') {
    await remember(sessionId, 'denied', host);
    throw new ToolError(refused);
  }
  throw new ToolError(
    outcome === 'timeout'
      ? `Nobody answered the request to allow ${host} within ${Math.round(waitMs / 1000)}s. Ask the user to watch for the approval window, then retry.`
      : `The request to allow ${host} was cancelled.`,
  );
}

/** An explicit act of the user (sharing a tab) allows its site for the session and lifts an earlier refusal. */
export async function allowForSession(sessionId: string, host: string): Promise<void> {
  await remember(sessionId, 'allowed', host);
  const all = await loadSites();
  all[sessionId]!.denied = all[sessionId]!.denied.filter((h) => h !== host);
  await chrome.storage.session.set({ [STORAGE_KEY]: all });
}

export function describeRequest(id: string): { host: string; sessionId: string; plan?: Pending['plan'] } | null {
  const p = pending.get(id);
  return p ? { host: p.host, sessionId: p.sessionId, ...(p.plan ? { plan: p.plan } : {}) } : null;
}

export async function decide(id: string, decision: Decision): Promise<void> {
  const p = pending.get(id);
  if (!p) return;
  // Store the grant before resolving, so the waiting call and its re-check both see it.
  if (p.plan) {
    // A plan is only ever approved for the session.
    if (decision !== 'deny') for (const domain of p.plan.domains) await remember(p.sessionId, 'allowed', domain);
  } else {
    if (decision === 'session') await remember(p.sessionId, 'allowed', p.host);
    if (decision === 'always') {
      const { allowedHosts } = await getSettings();
      await saveSettings({ allowedHosts: [...new Set([...allowedHosts, p.host])] });
    }
  }
  p.settle(decision);
}

/** The user closed an approval window without choosing. */
export function windowClosed(windowId: number): void {
  for (const p of [...pending.values()]) {
    if (p.windowId !== windowId) continue;
    p.windowId = undefined;
    p.settle('deny');
  }
}

export function cancelRequests(sessionId?: string): void {
  for (const p of [...pending.values()]) if (!sessionId || p.sessionId === sessionId) p.settle('cancelled');
}

export async function forgetSession(sessionId: string): Promise<void> {
  cancelRequests(sessionId);
  const all = await loadSites();
  delete all[sessionId];
  await chrome.storage.session.set({ [STORAGE_KEY]: all });
}
