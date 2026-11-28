/**
 * Page-side engine for read_page / find / form_input / file_upload. Runs in the extension's isolated
 * world (injected with chrome.scripting), so page scripts cannot see or tamper with the ref map.
 *
 * Refs are WeakRefs: a ref to a removed or garbage-collected node reports that instead of silently
 * acting on the wrong element.
 */

export interface ReadPageOptions {
  filter?: 'interactive' | 'all';
  depth?: number;
  refId?: string;
  maxChars?: number;
}

export interface UploadFile {
  name: string;
  mimeType: string;
  data: string;
}

export type RefTarget =
  | { ok: true; x: number; y: number; width: number; height: number; description: string }
  | { ok: false; error: string };

export interface A11yApi {
  readPage(opts: ReadPageOptions): string;
  find(query: string): string;
  locate(ref: string, scroll: boolean): RefTarget;
  formInput(ref: string, value: string | boolean | number): { ok: boolean; message: string };
  setFiles(ref: string, files: UploadFile[]): { ok: boolean; message: string };
  dropFiles(x: number, y: number, files: UploadFile[]): { ok: boolean; message: string };
  pageText(maxChars: number): string;
  viewport(): { width: number; height: number; dpr: number; scrollX: number; scrollY: number };
}

const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'HEAD', 'META', 'LINK', 'BR', 'WBR', 'DEVIN-CHROME-EXTENSION-INDICATOR']);

const INTERACTIVE_ROLES = new Set([
  'button', 'link', 'checkbox', 'radio', 'switch', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio',
  'option', 'textbox', 'searchbox', 'combobox', 'listbox', 'slider', 'spinbutton', 'treeitem',
]);

/** Roles worth showing in the "all" tree even when not interactive. */
const STRUCTURAL_ROLES = new Set([
  'heading', 'img', 'navigation', 'main', 'banner', 'contentinfo', 'complementary', 'form', 'search',
  'dialog', 'alertdialog', 'alert', 'table', 'row', 'cell', 'columnheader', 'rowheader', 'list', 'listitem',
  'region', 'article', 'paragraph', 'iframe', 'group', 'tablist', 'tabpanel', 'menu', 'menubar', 'toolbar',
  'tree', 'grid', 'status', 'label', 'figure', 'video', 'audio',
]);

/** Roles whose accessible name is computed from their text content. */
const CONTENT_NAMED_ROLES = new Set([
  'button', 'link', 'heading', 'cell', 'columnheader', 'rowheader', 'listitem', 'paragraph', 'label', 'option',
  'tab', 'alert', 'status', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'treeitem', 'checkbox', 'radio', 'switch',
]);

/** Never descend into these: their content is fully described by the line itself. */
const LEAF_ROLES = new Set(['textbox', 'searchbox', 'combobox', 'listbox', 'slider', 'spinbutton', 'img', 'option', 'iframe']);

const CONTROL_SELECTOR =
  'a[href], button, input:not([type="hidden"]), select, textarea, [contenteditable=""], [contenteditable="true"], ' +
  '[role="button"], [role="link"], [role="checkbox"], [role="radio"], [role="tab"], [role="menuitem"], [role="textbox"], [role="combobox"], [onclick]';

const SENSITIVE_AUTOCOMPLETE = /current-password|new-password|one-time-code|cc-number|cc-csc|cc-exp/i;

/** Field names and labels that suggest a secret. Best effort: it cannot recognise every secret. */
const SENSITIVE_HINT =
  /pass[-_ ]?(word|wd|code|phrase)|(^|[^a-z])(pwd|otp|cvv|cvc|ssn)([^a-z]|$)|secret|token|(api|private|access)[-_ ]?key|card[-_ ]?(number|num|no)(?![a-z])|密码|口令|密钥|验证码/i;

function isEditable(el: Element): boolean {
  const ce = (el as HTMLElement).isContentEditable;
  if (ce !== undefined) return ce;
  const attr = el.getAttribute('contenteditable');
  return attr === '' || attr === 'true' || attr === 'plaintext-only';
}

function collapse(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}

function clip(s: string, n = 100): string {
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}

function quote(s: string): string {
  return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/** Bounds on one walk of the page, so a huge or ever-changing document cannot stall the tab. */
export interface WalkLimits {
  maxElements: number;
  maxMs: number;
  now: () => number;
}

const DEFAULT_LIMITS: WalkLimits = { maxElements: 10_000, maxMs: 1500, now: () => Date.now() };

export function createA11yApi(doc: Document, limits: Partial<WalkLimits> = {}): A11yApi {
  const { maxElements, maxMs, now } = { ...DEFAULT_LIMITS, ...limits };

  /** Counts visited elements; once a limit is hit, `stopped` says which and spend() stays false. */
  const meter = () => {
    const deadline = now() + maxMs;
    let count = 0;
    const m = {
      stopped: null as string | null,
      spend(): boolean {
        if (m.stopped) return false;
        if (++count > maxElements) m.stopped = `${maxElements} elements`;
        // Reading the clock on every element would cost more than it saves.
        else if (count % 32 === 0 && now() > deadline) m.stopped = `${maxMs} ms`;
        return m.stopped === null;
      },
    };
    return m;
  };

  const win = doc.defaultView as Window & typeof globalThis;
  const refToEl = new Map<string, WeakRef<Element>>();
  const elToRef = new WeakMap<Element, string>();
  let counter = 0;

  const refFor = (el: Element): string => {
    let ref = elToRef.get(el);
    if (!ref) {
      ref = `ref_${++counter}`;
      elToRef.set(el, ref);
      refToEl.set(ref, new WeakRef(el));
    }
    return ref;
  };

  const resolve = (ref: string): Element | string => {
    const weak = refToEl.get(ref);
    if (!weak) return `Unknown reference ${ref}. Call read_page or find again to get fresh references.`;
    const el = weak.deref();
    if (!el) return `Element ${ref} was garbage collected. Call read_page or find again.`;
    if (!el.isConnected) return `Element ${ref} is no longer in the document. Call read_page or find again.`;
    return el;
  };

  /** form_input / file_upload on a <label> act on the control it labels. */
  const resolveControl = (ref: string): Element | string => {
    const el = resolve(ref);
    return typeof el !== 'string' && el instanceof win.HTMLLabelElement && el.control ? el.control : el;
  };

  const isHidden = (el: Element): boolean => {
    if ((el as HTMLElement).hidden || el.getAttribute('aria-hidden') === 'true') return true;
    if (el instanceof win.HTMLInputElement && el.type === 'hidden') return true;
    const style = win.getComputedStyle(el);
    return style.display === 'none' || style.visibility === 'hidden';
  };

  const roleOf = (el: Element): string | null => {
    const explicit = el.getAttribute('role')?.split(/\s+/)[0];
    if (explicit && explicit !== 'presentation' && explicit !== 'none') return explicit;
    const tag = el.tagName;
    switch (tag) {
      case 'A':
        return el.hasAttribute('href') ? 'link' : null;
      case 'BUTTON':
      case 'SUMMARY':
        return 'button';
      case 'INPUT': {
        const type = (el as HTMLInputElement).type;
        if (['button', 'submit', 'reset', 'image'].includes(type)) return 'button';
        if (type === 'checkbox') return 'checkbox';
        if (type === 'radio') return 'radio';
        if (type === 'range') return 'slider';
        if (type === 'number') return 'spinbutton';
        if (type === 'search') return 'searchbox';
        if (type === 'file') return 'button';
        return 'textbox';
      }
      case 'TEXTAREA':
        return 'textbox';
      case 'SELECT':
        return (el as HTMLSelectElement).multiple ? 'listbox' : 'combobox';
      case 'OPTION':
        return 'option';
      case 'IMG':
        return el.getAttribute('alt') === '' ? null : 'img';
      case 'H1': case 'H2': case 'H3': case 'H4': case 'H5': case 'H6':
        return 'heading';
      case 'NAV':
        return 'navigation';
      case 'MAIN':
        return 'main';
      case 'HEADER':
        return 'banner';
      case 'FOOTER':
        return 'contentinfo';
      case 'ASIDE':
        return 'complementary';
      case 'FORM':
        return 'form';
      case 'TABLE':
        return 'table';
      case 'TR':
        return 'row';
      case 'TD':
        return 'cell';
      case 'TH':
        return 'columnheader';
      case 'UL': case 'OL':
        return 'list';
      case 'LI':
        return 'listitem';
      case 'DIALOG':
        return 'dialog';
      case 'P':
        return 'paragraph';
      case 'ARTICLE':
        return 'article';
      case 'LABEL':
        return 'label';
      case 'IFRAME':
        return 'iframe';
      case 'FIGURE':
        return 'figure';
      case 'VIDEO':
        return 'video';
      case 'AUDIO':
        return 'audio';
      case 'FIELDSET':
        return 'group';
      case 'SECTION':
        return el.hasAttribute('aria-label') || el.hasAttribute('aria-labelledby') ? 'region' : null;
    }
    if (isEditable(el) && !(el.parentElement && isEditable(el.parentElement))) return 'textbox';
    return null;
  };

  const isInteractive = (el: Element, role: string | null): boolean => {
    if (role && INTERACTIVE_ROLES.has(role)) return true;
    if (el.hasAttribute('onclick')) return true;
    const tabindex = el.getAttribute('tabindex');
    return tabindex !== null && Number(tabindex) >= 0 && el.tagName !== 'IFRAME';
  };

  const textOf = (el: Element): string => collapse((el as HTMLElement).innerText ?? el.textContent ?? '');

  const nameOf = (el: Element, role: string | null): string => {
    const labelledby = el.getAttribute('aria-labelledby');
    if (labelledby) {
      const text = labelledby.split(/\s+/).map((id) => doc.getElementById(id)).filter(Boolean).map((n) => textOf(n!)).join(' ');
      if (text) return clip(text);
    }
    const aria = el.getAttribute('aria-label');
    if (aria?.trim()) return clip(collapse(aria));
    if (el instanceof win.HTMLInputElement || el instanceof win.HTMLTextAreaElement || el instanceof win.HTMLSelectElement) {
      const labels = el.labels ? [...el.labels].map(textOf).filter(Boolean) : [];
      if (labels.length) return clip(labels.join(' '));
      if (el instanceof win.HTMLInputElement && ['button', 'submit', 'reset'].includes(el.type) && el.value) return clip(el.value);
      const ph = el.getAttribute('placeholder');
      if (ph) return clip(collapse(ph));
    }
    if (el instanceof win.HTMLImageElement) return clip(collapse(el.alt || el.title || ''));
    const title = el.getAttribute('title');
    if (role && CONTENT_NAMED_ROLES.has(role)) {
      const text = textOf(el);
      if (text) return clip(text, role === 'paragraph' || role === 'listitem' || role === 'cell' ? 300 : 100);
    }
    return title ? clip(collapse(title)) : '';
  };

  /** Once a field has looked secret it stays secret, e.g. after "show password" turns it into a text input. */
  const knownSecret = new WeakSet<Element>();

  /** Text fields drawn as dots with CSS instead of type="password". */
  const isMasked = (el: Element): boolean => {
    const mask = win.getComputedStyle(el).getPropertyValue('-webkit-text-security');
    return mask !== '' && mask !== 'none';
  };

  const looksSecret = (el: Element): boolean => {
    const isSelect = el instanceof win.HTMLSelectElement;
    if (!(isSelect || el instanceof win.HTMLInputElement || el instanceof win.HTMLTextAreaElement)) return false;
    if (el instanceof win.HTMLInputElement) {
      if (el.type === 'password' || el.type === 'hidden') return true;
      if (['checkbox', 'radio', 'button', 'submit', 'reset', 'image'].includes(el.type)) return false;
    }
    if (SENSITIVE_AUTOCOMPLETE.test(el.getAttribute('autocomplete') ?? '')) return true;
    // Dropdowns are only secret when marked as card data: names like "token" there pick a kind, not a value.
    if (isSelect) return false;
    if (isMasked(el)) return true;
    const labels = el.labels ? [...el.labels].map((l) => l.getAttribute('aria-label') ?? l.textContent ?? '') : [];
    return [el.getAttribute('name'), el.id, el.getAttribute('aria-label'), el.getAttribute('placeholder'), ...labels].some(
      (hint) => !!hint && SENSITIVE_HINT.test(hint),
    );
  };

  const isSensitive = (el: Element): boolean => {
    if (knownSecret.has(el)) return true;
    const secret = looksSecret(el);
    if (secret) knownSecret.add(el);
    return secret;
  };

  const attrsOf = (el: Element, role: string | null): string => {
    const parts: string[] = [];
    if (role === 'heading') parts.push(`level=${el.tagName.match(/H(\d)/)?.[1] ?? el.getAttribute('aria-level') ?? '?'}`);
    if (el instanceof win.HTMLAnchorElement && el.getAttribute('href')) parts.push(`href=${quote(clip(el.getAttribute('href')!, 120))}`);
    if (el instanceof win.HTMLInputElement) {
      if (!['text', 'checkbox', 'radio', 'submit', 'button'].includes(el.type)) parts.push(`type=${el.type}`);
      if (el.type === 'checkbox' || el.type === 'radio') parts.push(el.checked ? 'checked' : 'unchecked');
      else if (el.type !== 'file' && !['button', 'submit', 'reset', 'image'].includes(el.type) && el.value)
        parts.push(`value=${isSensitive(el) ? '"[value redacted]"' : quote(clip(el.value, 80))}`);
      if (el.placeholder && nameOf(el, role) !== collapse(el.placeholder)) parts.push(`placeholder=${quote(clip(el.placeholder, 60))}`);
      if (el.required) parts.push('required');
    }
    if (el instanceof win.HTMLTextAreaElement && el.value) parts.push(`value=${isSensitive(el) ? '"[value redacted]"' : quote(clip(el.value, 80))}`);
    if (el instanceof win.HTMLSelectElement) {
      const selected = [...el.selectedOptions].map((o) => collapse(o.text));
      parts.push(`value=${isSensitive(el) ? '"[value redacted]"' : quote(clip(selected.join(', '), 80))}`);
      const opts = [...el.options].slice(0, 25).map((o) => quote(clip(collapse(o.text), 40)));
      parts.push(`options=[${opts.join(', ')}${el.options.length > 25 ? ', …' : ''}]`);
    }
    if ((el as HTMLButtonElement).disabled || el.getAttribute('aria-disabled') === 'true') parts.push('disabled');
    const expanded = el.getAttribute('aria-expanded');
    if (expanded) parts.push(`expanded=${expanded}`);
    const ariaChecked = el.getAttribute('aria-checked');
    if (ariaChecked && !(el instanceof win.HTMLInputElement)) parts.push(`checked=${ariaChecked}`);
    if (el.getAttribute('aria-selected') === 'true') parts.push('selected');
    if (el instanceof win.HTMLIFrameElement && el.src) parts.push(`src=${quote(clip(el.src, 120))}`);
    return parts.length ? ` ${parts.join(' ')}` : '';
  };

  const lineFor = (el: Element, role: string, omitName = false): string => {
    const name = omitName ? '' : nameOf(el, role);
    return `- ${role}${name ? ` ${quote(name)}` : ''} [${refFor(el)}]${attrsOf(el, role)}`;
  };

  const hasControls = (el: Element): boolean => el.querySelector(CONTROL_SELECTOR) !== null;

  const childrenOf = (node: Element): Element[] => {
    const kids = [...node.children];
    const shadow = (node as HTMLElement).shadowRoot;
    return shadow ? [...shadow.children, ...kids] : kids;
  };

  const readPage = (opts: ReadPageOptions): string => {
    const filter = opts.filter ?? 'all';
    const maxDepth = opts.depth ?? 15;
    const maxChars = opts.maxChars ?? 50_000;
    let root: Element = doc.body ?? doc.documentElement;
    if (opts.refId) {
      const r = resolve(opts.refId);
      if (typeof r === 'string') return `Error: ${r}`;
      root = r;
    }
    const lines: string[] = [];
    const work = meter();
    let chars = 0;
    // Stop walking as soon as the output is full instead of building it all and cutting it afterwards.
    const full = () => chars > maxChars;
    const emit = (line: string) => {
      lines.push(line);
      chars += line.length + 1;
    };

    const walk = (el: Element, depth: number, insideHidden = false) => {
      if (full() || SKIP_TAGS.has(el.tagName) || !work.spend()) return;
      const hidden = insideHidden || isHidden(el);
      // "all" includes what the user cannot see, clearly marked: hidden text is a common place to plant instructions.
      if (hidden && filter !== 'all') return;
      const mark = hidden ? ' (hidden)' : '';
      if (el.tagName.toLowerCase() === 'svg' && !el.hasAttribute('aria-label')) return;
      const role = roleOf(el);
      const interactive = isInteractive(el, role);
      const include = filter === 'interactive' ? interactive : interactive || (role !== null && STRUCTURAL_ROLES.has(role));
      // Nodes named after their content are leaves unless they contain controls (e.g. a paragraph with links);
      // then the name is dropped and the children are listed instead, to avoid printing the text twice.
      const contentNamed = include && role !== null && CONTENT_NAMED_ROLES.has(role);
      const recurse = !include || (role !== null && LEAF_ROLES.has(role) ? false : !contentNamed || hasControls(el));
      if (include) {
        if (depth >= maxDepth) return;
        emit('  '.repeat(depth) + lineFor(el, role ?? 'generic', contentNamed && recurse) + mark);
      }
      if (!recurse) return;
      const childDepth = include ? depth + 1 : depth;
      if (filter === 'all') {
        for (const node of el.childNodes) {
          if (full() || work.stopped) break;
          if (node.nodeType === 3) {
            const text = collapse(node.textContent ?? '');
            if (text) emit(`${'  '.repeat(childDepth)}- text ${quote(clip(text, 300))}${mark}`);
          } else if (node.nodeType === 1) {
            walk(node as Element, childDepth, hidden);
          }
        }
        const shadow = (el as HTMLElement).shadowRoot;
        if (shadow) for (const c of shadow.children) walk(c, childDepth, hidden);
      } else {
        for (const c of childrenOf(el)) walk(c, childDepth, hidden);
      }
    };
    walk(root, 0);

    const header = `Page: ${doc.title || '(untitled)'}\nURL: ${win.location.href}\nViewport: ${win.innerWidth}x${win.innerHeight}, scroll ${Math.round(win.scrollX)},${Math.round(win.scrollY)} of ${doc.documentElement.scrollWidth}x${doc.documentElement.scrollHeight}\n\n`;
    let body = lines.join('\n') || (filter === 'interactive' ? '(no interactive elements found)' : '(empty page)');
    const narrow = 'Use ref_id to read a subtree, filter: "interactive", or a smaller depth.';
    if (body.length > maxChars) {
      const cut = body.lastIndexOf('\n', maxChars);
      body = `${body.slice(0, cut > 0 ? cut : maxChars)}\n… truncated at the limit of ${maxChars} chars. ${narrow}`;
    } else if (work.stopped) {
      body += `\n… incomplete: the page is very large and reading stopped after ${work.stopped}. ${narrow}`;
    }
    return header + body;
  };

  const SYNONYMS: Record<string, string[]> = {
    button: ['button'],
    btn: ['button'],
    link: ['link'],
    field: ['textbox', 'searchbox', 'combobox', 'spinbutton'],
    input: ['textbox', 'searchbox', 'combobox', 'spinbutton'],
    box: ['textbox', 'searchbox', 'checkbox'],
    textbox: ['textbox'],
    checkbox: ['checkbox'],
    radio: ['radio'],
    dropdown: ['combobox', 'listbox'],
    select: ['combobox', 'listbox'],
    menu: ['menu', 'menuitem', 'combobox'],
    tab: ['tab'],
    image: ['img'],
    heading: ['heading'],
    title: ['heading'],
    search: ['searchbox'],
  };

  const find = (query: string): string => {
    const tokens = collapse(query.toLowerCase()).split(/[\s,.;:!?"'()]+/).filter((t) => t.length > 1 && !['the', 'a', 'an', 'to', 'for', 'of', 'on', 'in', 'and', 'with'].includes(t));
    if (!tokens.length) return 'Empty query.';
    const scored: Array<{ el: Element; role: string; score: number }> = [];
    const work = meter();
    const visit = (el: Element) => {
      if (SKIP_TAGS.has(el.tagName) || !work.spend() || isHidden(el)) return;
      const role = roleOf(el);
      if (role && (isInteractive(el, role) || STRUCTURAL_ROLES.has(role))) {
        const hay = [
          role,
          nameOf(el, role),
          el.getAttribute('placeholder'),
          el.getAttribute('name'),
          el.id,
          el.getAttribute('type'),
          el.getAttribute('title'),
          el.getAttribute('data-testid'),
          el.getAttribute('autocomplete'),
        ].filter(Boolean).join(' ').toLowerCase();
        let score = 0;
        for (const t of tokens) {
          if (hay.includes(t)) score += 2;
          else if (SYNONYMS[t]?.includes(role)) score += 1;
        }
        if (score > 0) scored.push({ el, role, score: score + (isInteractive(el, role) ? 0.5 : 0) });
      }
      for (const c of childrenOf(el)) {
        if (work.stopped) break;
        visit(c);
      }
    };
    if (doc.body) visit(doc.body);
    scored.sort((a, b) => b.score - a.score);
    const top = scored.slice(0, 20);
    const partial = work.stopped
      ? `\n… the page is very large and the search stopped after ${work.stopped}; there may be more matches. Narrow it down with read_page and ref_id.`
      : '';
    if (!top.length) return `No elements matched "${query}". Try read_page with filter: "interactive".${partial}`;
    return `Found ${scored.length} match${scored.length === 1 ? '' : 'es'}${scored.length > 20 ? ' (showing 20)' : ''}:\n` + top.map((s) => lineFor(s.el, s.role)).join('\n') + partial;
  };

  const describe = (el: Element): string => {
    const role = roleOf(el) ?? el.tagName.toLowerCase();
    const name = nameOf(el, role);
    return `${role}${name ? ` ${quote(name)}` : ''}`;
  };

  const locate = (ref: string, scroll: boolean): RefTarget => {
    const el = resolve(ref);
    if (typeof el === 'string') return { ok: false, error: el };
    isSensitive(el);
    let rect = el.getBoundingClientRect();
    const inView = rect.top >= 0 && rect.left >= 0 && rect.bottom <= win.innerHeight && rect.right <= win.innerWidth;
    if (scroll && !inView) {
      el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' as ScrollBehavior });
      rect = el.getBoundingClientRect();
    }
    if (rect.width === 0 && rect.height === 0) return { ok: false, error: `Element ${ref} (${describe(el)}) has no size; it may be hidden.` };
    return { ok: true, x: rect.left + rect.width / 2, y: rect.top + rect.height / 2, width: rect.width, height: rect.height, description: describe(el) };
  };

  const fire = (el: Element, type: string) => el.dispatchEvent(new win.Event(type, { bubbles: true }));

  const formInput = (ref: string, value: string | boolean | number): { ok: boolean; message: string } => {
    const el = resolveControl(ref);
    if (typeof el === 'string') return { ok: false, message: el };
    const desc = describe(el);
    if ((el as HTMLInputElement).disabled) return { ok: false, message: `${desc} is disabled.` };
    if (el instanceof win.HTMLSelectElement) {
      const wanted = String(value).trim().toLowerCase();
      const option = [...el.options].find((o) => o.value.toLowerCase() === wanted) ?? [...el.options].find((o) => collapse(o.text).toLowerCase() === wanted) ?? [...el.options].find((o) => collapse(o.text).toLowerCase().includes(wanted));
      if (!option) return { ok: false, message: `No option "${value}" in ${desc}. Options: ${[...el.options].map((o) => quote(collapse(o.text))).join(', ')}` };
      el.value = option.value;
      option.selected = true;
      fire(el, 'input');
      fire(el, 'change');
      return { ok: true, message: `Selected ${isSensitive(el) ? '"[value redacted]"' : quote(collapse(option.text))} in ${desc}.` };
    }
    if (el instanceof win.HTMLInputElement && (el.type === 'checkbox' || el.type === 'radio')) {
      const want = typeof value === 'boolean' ? value : ['true', 'on', '1', 'yes', 'checked'].includes(String(value).toLowerCase());
      if (el.checked !== want) {
        if (el.type === 'radio' && !want) return { ok: false, message: `Cannot uncheck radio ${desc}; select another option instead.` };
        el.click();
        if (el.checked !== want) {
          el.checked = want;
          fire(el, 'input');
          fire(el, 'change');
        }
      }
      return { ok: true, message: `${desc} is now ${el.checked ? 'checked' : 'unchecked'}.` };
    }
    if (el instanceof win.HTMLInputElement || el instanceof win.HTMLTextAreaElement) {
      if (el instanceof win.HTMLInputElement && el.type === 'file') return { ok: false, message: `${desc} is a file input; use file_upload.` };
      (el as HTMLElement).focus();
      // Use the prototype setter so React/Vue controlled inputs notice the change.
      const proto = el instanceof win.HTMLTextAreaElement ? win.HTMLTextAreaElement.prototype : win.HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(el, String(value));
      el.dispatchEvent(new win.InputEvent('input', { bubbles: true, inputType: 'insertReplacementText', data: String(value) }));
      fire(el, 'change');
      return { ok: true, message: `Set ${desc} to ${isSensitive(el) ? '"[value redacted]"' : quote(clip(String(value), 80))}.` };
    }
    if (isEditable(el)) {
      (el as HTMLElement).focus();
      const sel = win.getSelection();
      const range = doc.createRange();
      range.selectNodeContents(el);
      sel?.removeAllRanges();
      sel?.addRange(range);
      const inserted = typeof doc.execCommand === 'function' && doc.execCommand('insertText', false, String(value));
      if (!inserted) {
        el.textContent = String(value);
        fire(el, 'input');
      }
      return { ok: true, message: `Set ${desc} to ${quote(clip(String(value), 80))}.` };
    }
    return { ok: false, message: `${desc} is not a form control. Use computer with action "left_click" / "type" instead.` };
  };

  const transferOf = (files: UploadFile[]): DataTransfer => {
    const dt = new win.DataTransfer();
    for (const f of files) {
      const bin = win.atob(f.data);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      dt.items.add(new win.File([bytes], f.name, { type: f.mimeType }));
    }
    return dt;
  };

  const dropFiles = (x: number, y: number, files: UploadFile[]): { ok: boolean; message: string } => {
    const target = doc.elementFromPoint(x, y);
    if (!target) return { ok: false, message: 'There is nothing at that position.' };
    const dataTransfer = transferOf(files);
    const send = (type: string) =>
      target.dispatchEvent(new win.DragEvent(type, { bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y, dataTransfer }));
    send('dragenter');
    // A drop target says it accepts the drag by cancelling dragover.
    const accepted = !send('dragover');
    if (!accepted) return { ok: false, message: `${describe(target)} does not accept dropped files. Use ref with a file input instead.` };
    send('drop');
    return { ok: true, message: `Dropped ${files.map((f) => f.name).join(', ')} on ${describe(target)}. Take a screenshot to check the result.` };
  };

  const setFiles = (ref: string, files: UploadFile[]): { ok: boolean; message: string } => {
    const el = resolveControl(ref);
    if (typeof el === 'string') return { ok: false, message: el };
    if (!(el instanceof win.HTMLInputElement) || el.type !== 'file') return { ok: false, message: `${describe(el)} is not an <input type="file">.` };
    el.files = transferOf(files).files;
    fire(el, 'input');
    fire(el, 'change');
    return { ok: true, message: `Attached ${files.map((f) => f.name).join(', ')} to ${describe(el)}.` };
  };

  const pageText = (maxChars: number): string => {
    const root = doc.querySelector('main, [role="main"], article') ?? doc.body;
    const raw = root ? ((root as HTMLElement).innerText ?? root.textContent ?? '') : '';
    let text = raw.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
    if (text.length > maxChars) text = `${text.slice(0, maxChars)}\n… truncated (${text.length} chars total)`;
    return `Title: ${doc.title}\nURL: ${win.location.href}\n\n${text}`;
  };

  const viewport = () => ({ width: win.innerWidth, height: win.innerHeight, dpr: win.devicePixelRatio || 1, scrollX: win.scrollX, scrollY: win.scrollY });

  return { readPage, find, locate, formInput, setFiles, dropFiles, pageText, viewport };
}
