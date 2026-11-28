import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';
import { createA11yApi } from '../../src/extension/content/a11yCore.js';

const HTML = `<!doctype html><html><head><title>Signup</title><style>.gone{display:none}</style></head><body>
  <nav aria-label="Main"><a href="/home">Home</a><a href="/docs">Docs</a></nav>
  <main>
    <h1>Create account</h1>
    <p>Already registered? <a href="/login">Sign in</a></p>
    <p>Plain paragraph text.</p>
    <form>
      <label for="email">Email</label><input id="email" type="email" placeholder="you@example.com">
      <label>Password <input type="password" value="hunter2"></label>
      <select id="country" aria-label="Country"><option value="us">United States</option><option value="de">Germany</option></select>
      <input type="checkbox" id="tos"><label for="tos">Accept terms</label>
      <textarea aria-label="Bio"></textarea>
      <div contenteditable="true" aria-label="Notes"></div>
      <input type="file" aria-label="Avatar">
      <button type="submit">Sign up</button>
      <button class="gone">Hidden</button>
    </form>
  </main>
</body></html>`;

function setup() {
  const dom = new JSDOM(HTML, { url: 'https://example.com/signup' });
  const api = createA11yApi(dom.window.document);
  return { dom, api, doc: dom.window.document };
}

const refOf = (tree: string, needle: string) => tree.split('\n').find((l) => l.includes(needle))!.match(/\[(ref_\d+)\]/)![1]!;

describe('a11y engine', () => {
  it('renders a tree with roles, names, refs and redacted secrets', () => {
    const { api } = setup();
    const tree = api.readPage({});
    expect(tree).toContain('Page: Signup');
    expect(tree).toContain('URL: https://example.com/signup');
    expect(tree).toMatch(/- navigation "Main" \[ref_\d+\]/);
    expect(tree).toMatch(/- link "Home" \[ref_\d+\] href="\/home"/);
    expect(tree).toMatch(/- heading "Create account" \[ref_\d+\] level=1/);
    expect(tree).toMatch(/- textbox "Email" \[ref_\d+\] type=email placeholder="you@example.com"/);
    expect(tree).toMatch(/- combobox "Country" \[ref_\d+\] value="United States" options=\["United States", "Germany"\]/);
    expect(tree).toContain('value="[value redacted]"');
    expect(tree).not.toContain('hunter2');
    // "all" lists what the user cannot see, marked as such; "interactive" and find leave it out.
    expect(tree).toMatch(/- button "Hidden" \[ref_\d+\] \(hidden\)/);
    expect(api.readPage({ filter: 'interactive' })).not.toContain('Hidden');
    expect(api.find('hidden button')).not.toContain('"Hidden"');
    // A paragraph holding a link lists its children instead of duplicating the text.
    expect(tree).toMatch(/- paragraph \[ref_\d+\]\n\s+- text "Already registered\?"\n\s+- link "Sign in"/);
    expect(tree).toMatch(/- paragraph "Plain paragraph text\." \[ref_\d+\]/);
  });

  it('filters to interactive elements and keeps refs stable', () => {
    const { api } = setup();
    const all = api.readPage({});
    const interactive = api.readPage({ filter: 'interactive' });
    expect(interactive).not.toContain('heading');
    expect(interactive).toContain('button "Sign up"');
    expect(refOf(interactive, 'Sign up')).toBe(refOf(all, 'Sign up'));
  });

  it('truncates at a line boundary with a note', () => {
    const { api } = setup();
    const out = api.readPage({ maxChars: 200 });
    expect(out).toMatch(/truncated at the limit of 200 chars/);
  });

  it('reads a subtree by ref', () => {
    const { api } = setup();
    const formRef = refOf(api.readPage({}), '- form');
    const sub = api.readPage({ refId: formRef });
    expect(sub).not.toContain('navigation');
    expect(sub).toContain('Sign up');
  });

  it('finds elements by description', () => {
    const { api } = setup();
    const r = api.find('email field');
    expect(r.split('\n')[1]).toMatch(/textbox "Email"/);
    expect(api.find('sign up button').split('\n')[1]).toMatch(/button "Sign up"/);
    expect(api.find('zzzz')).toMatch(/No elements matched/);
  });

  it('fills inputs, selects, checkboxes and contenteditable with events', () => {
    const { api, doc } = setup();
    const tree = api.readPage({});
    const email = doc.getElementById('email') as HTMLInputElement;
    const events: string[] = [];
    email.addEventListener('input', () => events.push('input'));
    email.addEventListener('change', () => events.push('change'));

    expect(api.formInput(refOf(tree, 'textbox "Email"'), 'a@b.co')).toMatchObject({ ok: true });
    expect(email.value).toBe('a@b.co');
    expect(events).toEqual(['input', 'change']);

    expect(api.formInput(refOf(tree, '"Country"'), 'germany')).toMatchObject({ ok: true, message: expect.stringContaining('Germany') });
    expect((doc.getElementById('country') as HTMLSelectElement).value).toBe('de');
    expect(api.formInput(refOf(tree, '"Country"'), 'France')).toMatchObject({ ok: false });

    // Targeting the <label> acts on its checkbox.
    expect(api.formInput(refOf(tree, 'label "Accept terms"'), true)).toMatchObject({ ok: true });
    expect((doc.getElementById('tos') as HTMLInputElement).checked).toBe(true);

    expect(api.formInput(refOf(tree, '"Bio"'), 'hi')).toMatchObject({ ok: true });
    expect(api.formInput(refOf(tree, '"Notes"'), 'note')).toMatchObject({ ok: true });
    expect(doc.querySelector('[contenteditable]')!.textContent).toBe('note');

    const pw = api.formInput(refOf(tree, 'redacted'), 'secret');
    expect(pw.message).not.toContain('secret');
    expect(api.formInput(refOf(tree, 'heading'), 'x')).toMatchObject({ ok: false });
  });

  // jsdom has no DataTransfer, so the success path of setFiles is covered by the live browser check only.
  it('refuses file uploads to non-file elements and file inputs in form_input', () => {
    const { api } = setup();
    const tree = api.readPage({});
    expect(api.setFiles(refOf(tree, 'textbox "Email"'), [{ name: 'a', mimeType: 'text/plain', data: '' }])).toMatchObject({ ok: false, message: expect.stringMatching(/not an <input type="file">/) });
    expect(api.formInput(refOf(tree, '"Avatar"'), 'x')).toMatchObject({ ok: false, message: expect.stringMatching(/file_upload/) });
  });

  it('reports stale and unknown refs', () => {
    const { api, doc } = setup();
    const ref = refOf(api.readPage({}), 'Sign up');
    doc.querySelector('button[type=submit]')!.remove();
    expect(api.locate(ref, false)).toMatchObject({ ok: false, error: expect.stringMatching(/no longer in the document/) });
    expect(api.formInput('ref_9999', 'x')).toMatchObject({ ok: false, message: expect.stringMatching(/Unknown reference/) });
  });

  it('extracts main text', () => {
    const { api } = setup();
    const text = api.pageText(50_000);
    expect(text).toContain('Title: Signup');
    expect(text).toContain('Create account');
    expect(text).not.toContain('Docs');
  });
});

describe('secret redaction', () => {
  it('redacts fields that look like secrets, not just password inputs', () => {
    const dom = new JSDOM(`<body>
      <input type="text" name="password" value="S1">
      <input type="text" name="api_key" value="S2">
      <textarea aria-label="Private key">S3</textarea>
      <label for="t">Access token</label><input id="t" value="S4">
      <input type="text" aria-label="登录密码" value="S5">
      <input type="text" name="passenger" value="visible1">
      <input type="text" name="shipping_note" value="visible2">
      <textarea aria-label="Comment">visible3</textarea>
    </body>`);
    const tree = createA11yApi(dom.window.document).readPage({});
    for (let i = 1; i <= 5; i++) expect(tree).not.toContain(`S${i}`);
    for (let i = 1; i <= 3; i++) expect(tree).toContain(`visible${i}`);
  });
});

describe('walk limits', () => {
  const many = () => new JSDOM(`<body>${Array.from({ length: 500 }, (_, i) => `<button>Item ${i}</button>`).join('')}</body>`).window.document;

  it('stops after the element limit and says the result is incomplete', () => {
    const api = createA11yApi(many(), { maxElements: 50 });
    const tree = api.readPage({});
    expect(tree).toContain('Item 40');
    expect(tree).not.toContain('Item 60');
    expect(tree).toContain('stopped after 50 elements');
    expect(api.find('item button')).toContain('there may be more matches');
  });

  it('stops when the time budget runs out', () => {
    let t = 0;
    const api = createA11yApi(many(), { maxMs: 100, now: () => (t += 60) });
    expect(api.readPage({})).toContain('stopped after 100 ms');
  });

  it('stops walking once the output is full', () => {
    const doc = many();
    let named = 0;
    for (const b of doc.querySelectorAll('button')) {
      Object.defineProperty(b, 'innerText', { get: () => (named++, b.textContent) });
    }
    createA11yApi(doc).readPage({ maxChars: 1000 });
    expect(named).toBeLessThan(80);
  });

  it('says nothing about limits on an ordinary page', () => {
    expect(createA11yApi(many()).readPage({})).not.toMatch(/incomplete|truncated/);
  });
});

describe('redaction of disguised and revealed fields', () => {
  it('keeps a password redacted after "show password" turns it into text', () => {
    const doc = new JSDOM('<body><input id="f" type="password" aria-label="Field" value="S1"></body>').window.document;
    const api = createA11yApi(doc);
    expect(api.readPage({})).not.toContain('S1');
    (doc.getElementById('f') as HTMLInputElement).type = 'text';
    expect(api.readPage({})).not.toContain('S1');
    expect(api.find('field')).not.toContain('S1');
  });

  it('redacts text fields masked with CSS', () => {
    const dom = new JSDOM('<body><input aria-label="Code" value="S2"></body>');
    const real = dom.window.getComputedStyle.bind(dom.window);
    // jsdom does not implement -webkit-text-security, so report it the way Chrome would.
    dom.window.getComputedStyle = ((el: Element) => {
      const style = real(el);
      return el.tagName === 'INPUT' ? { display: style.display, visibility: style.visibility, getPropertyValue: () => 'disc' } : style;
    }) as typeof dom.window.getComputedStyle;
    expect(createA11yApi(dom.window.document).readPage({})).not.toContain('S2');
  });

  it('redacts the chosen value of card dropdowns, but not of ordinary ones', () => {
    const doc = new JSDOM(`<body>
      <select autocomplete="cc-exp-month" aria-label="Month"><option>01</option><option selected>07</option></select>
      <select aria-label="Token type"><option selected>Bearer</option></select>
    </body>`).window.document;
    const api = createA11yApi(doc);
    const tree = api.readPage({});
    expect(tree).toMatch(/"Month" \[ref_\d+\] value="\[value redacted\]"/);
    expect(tree).toContain('value="Bearer"');
    expect(api.formInput(refOf(tree, '"Month"'), '01').message).toContain('[value redacted]');
  });
});
