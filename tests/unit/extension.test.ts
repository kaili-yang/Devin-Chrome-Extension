import { beforeEach, describe, expect, it, vi } from 'vitest';

/** Just enough of the chrome.* APIs to drive the service-worker code in Node. */
function fakeChrome() {
  const listeners = <F extends (...a: any[]) => void>() => {
    const set = new Set<F>();
    return {
      addListener: (f: F) => set.add(f),
      removeListener: (f: F) => set.delete(f),
      emit: (...a: Parameters<F>) => [...set].forEach((f) => f(...a)),
    };
  };
  const debuggerEvent = listeners();
  const tabUpdated = listeners();
  const commands: Array<[string, any]> = [];
  const tab = { id: 1, groupId: 7, windowId: 1, active: true, url: 'about:blank', title: '' };
  const state = {
    settings: { siteAccess: 'all', consentVersion: 1 } as Record<string, unknown>,
    session: { sessionGroups: { S: 7 } } as Record<string, unknown>,
    opened: [] as string[],
    local: {} as Record<string, unknown>,
    injected: [] as string[],
    clickSeen: true as boolean | undefined,
    history: { currentIndex: 0, entries: [{ id: 1, url: 'about:blank' }] },
    navigate: {} as { errorText?: string; loaderId?: string },
    detached: 0,
  };
  const chrome = {
    debugger: {
      onEvent: debuggerEvent,
      onDetach: listeners(),
      attach: async () => {},
      detach: async () => void state.detached++,
      sendCommand: async (_t: unknown, method: string, params?: any) => {
        commands.push([method, params]);
        if (method === 'Page.getNavigationHistory') return state.history;
        if (method === 'Page.navigate') {
          if (!state.navigate.errorText && state.navigate.loaderId) {
            // The page finishes loading before Page.navigate even returns: the listener must already be there.
            tab.url = params.url;
            tabUpdated.emit(1, { status: 'complete' }, tab);
          }
          return state.navigate;
        }
        if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: { clientWidth: 800, clientHeight: 600, pageX: 0, pageY: 0 } };
        return {};
      },
    },
    tabs: { onRemoved: listeners(), onUpdated: tabUpdated, get: async () => tab, query: async () => [tab], update: async () => tab },
    tabGroups: { get: async () => ({ id: 7 }) },
    windows: {
      create: async ({ url }: { url: string }) => (state.opened.push(url), { id: 100 + state.opened.length }),
      remove: async () => {},
    },
    scripting: {
      executeScript: async (o: { files?: string[]; args?: unknown[] }) => {
        const args = (o.args ?? []) as unknown[];
        // The indicator calls pass strings; the click watcher passes coordinates to arm and nothing to check.
        if (o.files || typeof args[0] === 'string') {
          state.injected.push(o.files?.[0] ?? args.join(':'));
          return [{ result: undefined }];
        }
        return [{ result: args.length ? true : state.clickSeen }];
      },
    },
    runtime: { getURL: (p: string) => `chrome-extension://test/${p}` },
    storage: {
      local: {
        get: async () => ({ settings: state.settings, ...structuredClone(state.local) }),
        set: async (v: Record<string, unknown>) => {
          if (v.settings) state.settings = v.settings as Record<string, unknown>;
          Object.assign(state.local, structuredClone(v));
        },
      },
      session: {
        get: async () => structuredClone(state.session),
        set: async (v: Record<string, unknown>) => void Object.assign(state.session, structuredClone(v)),
      },
    },
  };
  return { chrome, state, commands, tab, event: (method: string, params: object) => debuggerEvent.emit({ tabId: 1 }, method, params) };
}

let fake: ReturnType<typeof fakeChrome>;
let tools: typeof import('../../src/extension/tools.js');

beforeEach(async () => {
  vi.resetModules();
  fake = fakeChrome();
  vi.stubGlobal('chrome', fake.chrome);
  tools = await import('../../src/extension/tools.js');
});

const NEEDS_TAB = ['computer', 'find', 'form_input', 'read_page', 'get_page_text', 'javascript_tool', 'read_console_messages', 'read_network_requests', 'upload_image', 'gif_creator'];
const withDefaults = (tool: string, args: Record<string, unknown>): Record<string, unknown> => {
  if (tool === 'browser_batch') return { actions: (args.actions as Array<{ name: string; input: Record<string, unknown> }>).map((a) => ({ name: a.name, input: withDefaults(a.name, a.input) })) };
  return { ...(NEEDS_TAB.includes(tool) ? { tabId: 1 } : {}), ...(tool === 'javascript_tool' ? { action: 'javascript_exec' } : {}), ...args };
};
const run = (tool: string, args: Record<string, unknown>) => tools.dispatch(tool, withDefaults(tool, args), { sessionId: 'S' });
const text = (r: Awaited<ReturnType<typeof run>>) => r.content.map((c) => (c.type === 'text' ? c.text : '')).join('\n');
const sent = (method: string) => fake.commands.filter(([m]) => m === method).map(([, p]) => p);

describe('dialogs', () => {
  it.each([
    ['alert', true],
    ['confirm', false],
    ['prompt', false],
    ['beforeunload', false],
  ])('%s is answered with accept=%s and reported to the agent', async (type, accept) => {
    await tools.cdp.ensure(1);
    fake.event('Page.javascriptDialogOpening', { type, message: 'Delete everything?' });
    expect(sent('Page.handleJavaScriptDialog')).toEqual([{ accept }]);
    expect(text(await run('tabs_context_mcp', {}))).toMatch(/Note \(tab 1\).*Delete everything\?/);
  });
});

describe('blocked sites', () => {
  beforeEach(() => {
    fake.state.settings = { consentVersion: 1, siteAccess: 'all', blockedHosts: ['bank.com'] };
  });

  it('stops requests to blocked hosts and lets look-alikes through', async () => {
    await run('navigate', { url: 'https://ok.com' });
    expect(sent('Fetch.enable')[0]).toEqual({ patterns: [{ urlPattern: '*bank.com*' }] });
    fake.event('Fetch.requestPaused', { requestId: 'a', request: { url: 'https://www.bank.com./transfer' } });
    fake.event('Fetch.requestPaused', { requestId: 'b', request: { url: 'https://ok.com/?ref=bank.com' } });
    expect(sent('Fetch.failRequest')).toEqual([{ requestId: 'a', errorReason: 'BlockedByClient' }]);
    expect(sent('Fetch.continueRequest')).toEqual([{ requestId: 'b' }]);
  });

  it('refuses to go back to a blocked page', async () => {
    fake.state.history = { currentIndex: 1, entries: [{ id: 1, url: 'https://bank.com/' }, { id: 2, url: 'https://ok.com/' }] };
    const r = await run('navigate', { url: 'back', tabId: 1 });
    expect(r.isError).toBe(true);
    expect(sent('Runtime.evaluate')).toEqual([]);
  });

  it('hides the title and address of a blocked tab', async () => {
    Object.assign(fake.tab, { url: 'https://bank.com/account/42', title: 'Balance' });
    const out = text(await run('tabs_context_mcp', {}));
    expect(out).toContain('a site the user blocked');
    expect(out).not.toMatch(/Balance|account\/42/);
  });
});

describe('navigate', () => {
  it('hears a load that finishes immediately', async () => {
    fake.state.navigate = { loaderId: 'L' };
    expect(text(await run('navigate', { url: 'http://localhost:3000' }))).toMatch(/^Navigated: /);
  });

  it('reports network errors as failures', async () => {
    fake.state.navigate = { loaderId: 'L', errorText: 'net::ERR_NAME_NOT_RESOLVED' };
    const r = await run('navigate', { url: 'nope.invalid' });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain('ERR_NAME_NOT_RESOLVED');
  });

  it('does not wait for a load event on a same-document navigation', async () => {
    fake.state.navigate = {};
    expect(text(await run('navigate', { url: 'https://ok.com/#section' }))).toMatch(/^Navigated: /);
  });

  it('refuses local files', async () => {
    expect((await run('navigate', { url: 'file:///etc/passwd' })).isError).toBe(true);
    expect(sent('Page.navigate')).toEqual([]);
  });
});

describe('user controls', () => {
  it('keeps javascript_tool off until the user allows it, also inside a batch', async () => {
    for (const r of [
      await run('javascript_tool', { text: '1' }),
      await run('browser_batch', { actions: [{ name: 'javascript_tool', input: { text: '1' } }] }),
    ]) {
      expect(r.isError).toBe(true);
      expect(text(r)).toContain('turned off');
    }
    expect(sent('Runtime.evaluate')).toEqual([]);
    fake.state.settings = { consentVersion: 1, siteAccess: 'all', allowJavaScript: true };
    fake.commands.length = 0;
    await run('javascript_tool', { text: '1' }).catch(() => {});
    expect(sent('Runtime.evaluate')).toHaveLength(1);
  });

  it('detaches on pause and refuses to reattach', async () => {
    await tools.cdp.ensure(1);
    await tools.cdp.applyPolicy({ paused: true, blockedHosts: [] });
    expect(fake.state.detached).toBe(1);
    await expect(tools.cdp.ensure(1)).rejects.toThrow(/paused/);
  });

  it('will not click by coordinate without a screenshot to scale from', async () => {
    const r = await run('computer', { action: 'left_click', coordinate: [10, 10] });
    expect(text(r)).toContain('Take a screenshot');
    expect(sent('Input.dispatchMouseEvent')).toEqual([]);
  });
});

describe('per-site approval', () => {
  let permissions: typeof import('../../src/extension/permissions.js');

  beforeEach(async () => {
    permissions = await import('../../src/extension/permissions.js');
    fake.state.settings = { consentVersion: 1 };
    fake.state.navigate = { loaderId: 'L' };
  });

  const requestId = async (n = 1) => {
    await vi.waitFor(() => expect(fake.state.opened).toHaveLength(n));
    return new URL(fake.state.opened[n - 1]!).searchParams.get('id')!;
  };

  it('asks by default, waits for the answer, and does nothing before it', async () => {
    const call = run('navigate', { url: 'https://shop.com/cart' });
    const id = await requestId();
    expect(permissions.describeRequest(id)).toEqual({ host: 'shop.com', sessionId: 'S' });
    expect(sent('Page.navigate')).toEqual([]);
    await permissions.decide(id, 'session');
    expect((await call).isError).toBeUndefined();
    expect(sent('Page.navigate')).toHaveLength(1);
    // Allowed for this session only, and only this exact host.
    expect(await permissions.isApproved('S', 'https://shop.com/other')).toBe(true);
    expect(await permissions.isApproved('T', 'https://shop.com/')).toBe(false);
    expect(await permissions.isApproved('S', 'https://mail.shop.com/')).toBe(false);
  });

  it('remembers "always" in the settings', async () => {
    const call = run('navigate', { url: 'https://shop.com' });
    await permissions.decide(await requestId(), 'always');
    await call;
    expect(fake.state.settings.allowedHosts).toEqual(['shop.com']);
    expect(await permissions.isApproved('another-session', 'https://shop.com./')).toBe(true);
  });

  it.each([
    ['deny', async (id: string) => permissions.decide(id, 'deny')],
    ['closing the window', async () => permissions.windowClosed(101)],
  ])('refuses on %s and does not ask again in this session', async (_name, answer) => {
    const call = run('navigate', { url: 'https://shop.com' });
    const id = await requestId();
    await new Promise((r) => setTimeout(r, 0));
    await answer(id);
    expect(text(await call)).toContain('has not allowed Devin to use shop.com');
    expect((await run('navigate', { url: 'https://shop.com' })).isError).toBe(true);
    expect(fake.state.opened).toHaveLength(1);
    expect(sent('Page.navigate')).toEqual([]);
  });

  it('refuses when nobody answers or the request is cancelled', async () => {
    const call = run('navigate', { url: 'https://shop.com' });
    await requestId();
    permissions.cancelRequests();
    expect(text(await call)).toContain('was cancelled');
    vi.useFakeTimers();
    try {
      const second = run('navigate', { url: 'https://shop.com' });
      await vi.advanceTimersByTimeAsync(permissions.APPROVAL_TIMEOUT_MS + 1);
      expect(text(await second)).toContain('Nobody answered');
    } finally {
      vi.useRealTimers();
    }
  });

  it('opens one window for parallel calls to the same site', async () => {
    Object.assign(fake.tab, { url: 'https://shop.com/' });
    const calls = [run('computer', { action: 'wait', duration: 0 }), run('computer', { action: 'wait', duration: 0 })];
    const id = await requestId();
    await permissions.decide(id, 'session');
    for (const r of await Promise.all(calls)) expect(r.isError).toBeUndefined();
    expect(fake.state.opened).toHaveLength(1);
  });

  it('never asks for local development servers', async () => {
    for (const url of ['http://localhost:3000', 'http://app.localhost', 'http://127.0.0.1:8080', 'http://[::1]/']) {
      expect(await permissions.isApproved('S', url), url).toBe(true);
    }
    for (const url of ['http://localhost.evil.com', 'http://127.0.0.1.nip.io', 'http://192.168.1.1']) {
      expect(await permissions.isApproved('S', url), url).toBe(false);
    }
  });

  it('asks before reading a page the tab was redirected or clicked through to', async () => {
    Object.assign(fake.tab, { url: 'https://mail.com/inbox', title: 'Inbox (secret subject)' });
    expect(text(await run('tabs_context_mcp', {}))).toContain('mail.com (not allowed yet');
    expect(text(await run('tabs_context_mcp', {}))).not.toMatch(/secret subject|inbox/);
    const call = run('computer', { action: 'screenshot' });
    await permissions.decide(await requestId(), 'deny');
    expect((await call).isError).toBe(true);
    expect(sent('Page.captureScreenshot')).toEqual([]);
  });

  it('withholds a result when the tab leaves for another site while being read', async () => {
    Object.assign(fake.tab, { url: 'http://localhost/' });
    const original = fake.chrome.debugger.sendCommand;
    fake.chrome.debugger.sendCommand = async (t, method, params) => {
      if (method !== 'Runtime.evaluate') return original(t, method, params);
      fake.tab.url = 'https://mail.com/';
      return { result: { type: 'string', value: 'PRIVATE' } } as never;
    };
    fake.state.settings = { consentVersion: 1, allowJavaScript: true };
    const r = await run('javascript_tool', { text: '1' });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain('Result withheld');
    expect(text(r)).not.toContain('PRIVATE');
  });
});

describe('on-page indicator', () => {
  it('appears on attach and disappears when paused', async () => {
    await tools.cdp.ensure(1);
    await vi.waitFor(() => expect(fake.state.injected).toEqual(['content/indicator.js', 'setVisible:true']));
    await tools.cdp.applyPolicy({ paused: true, blockedHosts: [] });
    await vi.waitFor(() => expect(fake.state.injected.at(-1)).toBe('remove:true'));
  });

  it('is hidden while the screenshot is taken and restored even when the action fails', async () => {
    await tools.cdp.ensure(1);
    await vi.waitFor(() => expect(fake.state.injected).toHaveLength(2));
    fake.state.injected.length = 0;
    const r = await run('computer', { action: 'left_click', coordinate: [1, 1] });
    expect(r.isError).toBe(true);
    expect(fake.state.injected).toEqual(['setVisible:false', 'setVisible:true']);
  });
});

describe('click delivery', () => {
  const clickAt = async () => {
    await tools.cdp.ensure(1);
    const tab = fake.tab;
    Object.assign(tab, { url: 'about:blank' });
    // A ref-less click needs a screenshot scale; scrolling the real path is covered in the browser check.
    const original = fake.chrome.scripting.executeScript;
    fake.chrome.scripting.executeScript = async (o: { files?: string[]; args?: unknown[]; func?: unknown }) =>
      o.args?.[0] === 'locate' ? ([{ result: { ok: true, x: 5, y: 5, width: 1, height: 1, description: 'button "Go"' } }] as never) : original(o);
    return run('computer', { action: 'left_click', ref: 'ref_1' });
  };

  it('turns focus emulation on for controlled tabs', async () => {
    await tools.cdp.ensure(1);
    expect(sent('Emulation.setFocusEmulationEnabled')).toContainEqual({ enabled: true });
  });

  it('reports a click the page never received, and does not retry it', async () => {
    fake.state.clickSeen = false;
    const r = await clickAt();
    expect(r.isError).toBe(true);
    expect(text(r)).toContain('did not report receiving it');
    expect(sent('Input.dispatchMouseEvent').filter((e) => e.type === 'mousePressed')).toHaveLength(1);
  });

  it.each([
    ['received', true],
    ['gone because the click navigated', undefined],
  ])('succeeds when the document saw it or is %s', async (_n, seen) => {
    fake.state.clickSeen = seen;
    const r = await clickAt();
    expect(r.isError).toBeUndefined();
    expect(text(r)).toContain('left click on button "Go"');
  });
});

describe('logs stay with their domain', () => {
  const page = (url: string) => fake.event('Page.frameNavigated', { frame: { id: 'main', url } });
  const request = (requestId: string, url: string, type = 'Fetch') => fake.event('Network.requestWillBeSent', { requestId, frameId: 'main', type, request: { method: 'GET', url } });
  const log = (value: string) => fake.event('Runtime.consoleAPICalled', { type: 'log', args: [{ type: 'string', value }] });

  it('cannot read what another site logged earlier in the same tab', async () => {
    await tools.cdp.ensure(1);
    page('https://mail.com/inbox');
    log('mail secret line');
    request('1', 'https://mail.com/api/inbox');
    // The next page's own load request is sent before the tab switches over.
    request('2', 'https://shop.com/', 'Document');
    page('https://shop.com/');
    log('shop line');
    request('3', 'https://cdn.net/lib.js');
    Object.assign(fake.tab, { url: 'https://shop.com/' });
    const logs = text(await run('read_console_messages', {}));
    const net = text(await run('read_network_requests', {}));
    expect(logs).toContain('shop line');
    expect(logs).not.toContain('mail secret');
    expect(net).toContain('https://shop.com/');
    expect(net).toContain('cdn.net/lib.js');
    expect(net).not.toContain('mail.com');
    // Going back must not resurrect them either.
    page('https://mail.com/inbox');
    Object.assign(fake.tab, { url: 'https://mail.com/inbox' });
    expect(text(await run('read_console_messages', {}))).toBe('No console messages.');
  });
});

describe('redaction of logs', () => {
  it.each([
    ['https://a.com/cb?code=abc123&state=x#access_token=zzz999', ['abc123', 'zzz999'], 'state=x'],
    ['https://user:hunter2@a.com/p?api_key=K9&page=2', ['hunter2', 'K9'], 'page=2'],
    ['https://a.com/reset/eyJhbGciOi.eyJzdWIiOiIx.c2lnbmF0dXJl', ['eyJhbGciOi'], 'a.com/reset/'],
    ['https://a.com/f?X-Amz-Signature=deadbeef99&monkey=banana', ['deadbeef99'], 'monkey=banana'],
  ])('url %s', async (url, secrets, kept) => {
    const { redactUrl } = await import('../../src/extension/redact.js');
    for (const s of secrets) expect(redactUrl(url)).not.toContain(s);
    expect(redactUrl(url)).toContain(kept);
  });

  it('console text', async () => {
    const { redactText } = await import('../../src/extension/redact.js');
    const out = redactText('Authorization: Bearer abcdef123456 {"password":"p4ssw0rd!"} refresh_token=rt_998877 fetched https://a.com/?token=t0k3n ok');
    for (const s of ['abcdef123456', 'p4ssw0rd', 'rt_998877', 't0k3n']) expect(out).not.toContain(s);
    expect(out).toContain('ok');
    expect(redactText('the password field is empty')).toBe('the password field is empty');
  });
});

describe('time budget and cancellation', () => {
  it('stops a batch before an action it has no time for, and says what already ran', async () => {
    const actions = [{ name: 'computer', input: { action: 'wait', duration: 0, tabId: 1 } }];
    const r = await tools.dispatch('browser_batch', { actions: [...actions, ...actions] }, { sessionId: 'S', deadline: Date.now() + 5000 });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain('Stopped before action 1');
  });

  it('does nothing more once cancelled, even if the user approves afterwards', async () => {
    const permissions = await import('../../src/extension/permissions.js');
    fake.state.settings = { consentVersion: 1 };
    const abort = new AbortController();
    const call = tools.dispatch('browser_batch', { actions: [{ name: 'navigate', input: { url: 'https://shop.com' } }] }, { sessionId: 'S', signal: abort.signal });
    await vi.waitFor(() => expect(fake.state.opened).toHaveLength(1));
    const id = new URL(fake.state.opened[0]!).searchParams.get('id')!;
    abort.abort();
    await permissions.decide(id, 'session');
    expect((await call).isError).toBe(true);
    expect(sent('Page.navigate')).toEqual([]);
    expect(permissions.describeRequest(id)).toBeNull();
  });

  it('never waits for approval longer than the call has left', async () => {
    fake.state.settings = { consentVersion: 1 };
    vi.useFakeTimers();
    try {
      const call = tools.dispatch('navigate', { url: 'https://shop.com' }, { sessionId: 'S', deadline: Date.now() + 25_000 });
      await vi.advanceTimersByTimeAsync(20_001);
      expect(text(await call)).toContain('Nobody answered');
      const tooLate = await tools.dispatch('navigate', { url: 'https://other.com' }, { sessionId: 'S', deadline: Date.now() + 6_000 });
      expect(text(tooLate)).toContain('not enough time');
      expect(fake.state.opened).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('shortcuts, plans and screenshots', () => {
  it('lists saved shortcuts and hands back their instructions', async () => {
    const { saveShortcuts } = await import('../../src/extension/shortcuts.js');
    expect(text(await run('shortcuts_list', {}))).toContain('has not saved any');
    await saveShortcuts([{ command: '/check-signup', prompt: 'Open the signup page\nSubmit it empty' }, { command: '', prompt: 'ignored' }]);
    expect(text(await run('shortcuts_list', {}))).toMatch(/^check-signup \(shortcutId [\w-]+\): Open the signup page$/);
    expect(text(await run('shortcuts_execute', { command: 'check-signup' }))).toContain('Submit it empty');
    expect((await run('shortcuts_execute', { command: 'nope' })).isError).toBe(true);
  });

  it('allows every site of an approved plan, and none of a refused one', async () => {
    const permissions = await import('../../src/extension/permissions.js');
    fake.state.settings = { consentVersion: 1 };
    const ask = async (n: number, decision: 'session' | 'deny', domains: string[]) => {
      const call = run('update_plan', { domains, approach: ['look', 'report'] });
      await vi.waitFor(() => expect(fake.state.opened).toHaveLength(n));
      const id = new URL(fake.state.opened[n - 1]!).searchParams.get('id')!;
      expect(permissions.describeRequest(id)?.plan?.approach).toEqual(['look', 'report']);
      await permissions.decide(id, decision);
      return call;
    };
    expect((await ask(1, 'deny', ['a.com'])).isError).toBe(true);
    expect(await permissions.isApproved('S', 'https://a.com/')).toBe(false);
    expect((await ask(2, 'session', ['https://A.com/x', 'b.com'])).isError).toBeUndefined();
    for (const host of ['a.com', 'b.com']) expect(await permissions.isApproved('S', `https://${host}/`)).toBe(true);
    expect(fake.state.settings.allowedHosts).toBeUndefined();
  });

  it('never asks approval for a plan that includes a blocked site', async () => {
    fake.state.settings = { consentVersion: 1, blockedHosts: ['bank.com'] };
    expect(text(await run('update_plan', { domains: ['bank.com'], approach: ['x'] }))).toContain('blocked');
    expect(fake.state.opened).toEqual([]);
  });

  it('keeps a screenshot only for the session that took it, for a few minutes', async () => {
    const media = await import('../../src/extension/media.js');
    const id = media.keepImage('S', 'AAAA', 'image/jpeg');
    expect(media.takeImage('S', id)?.data).toBe('AAAA');
    expect(media.takeImage('other', id)).toBeNull();
    vi.useFakeTimers();
    try {
      vi.setSystemTime(Date.now() + media.IMAGE_TTL_MS + 1);
      expect(media.takeImage('S', id)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('data use consent', () => {
  it('does nothing at all before the user has agreed, or after the notice changes', async () => {
    for (const consentVersion of [undefined, 0]) {
      fake.state.settings = { siteAccess: 'all', consentVersion };
      for (const [tool, args] of [['tabs_context_mcp', {}], ['navigate', { url: 'https://a.com' }], ['computer', { action: 'screenshot' }], ['shortcuts_list', {}]] as const) {
        const r = await run(tool, args);
        expect(r.isError, tool).toBe(true);
        expect(text(r)).toContain('has not accepted the data use notice');
      }
    }
    expect(fake.commands).toEqual([]);
    expect(fake.state.injected).toEqual([]);
  });
});

describe('tabs whose address is unknown', () => {
  it('are not treated as belonging to no site', async () => {
    Object.assign(fake.tab, { url: undefined });
    const r = await run('computer', { action: 'screenshot' });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain('cannot be read');
    expect(sent('Page.captureScreenshot')).toEqual([]);
  });
});
