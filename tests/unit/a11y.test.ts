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
    expect(tree).not.toContain('Hidden');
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
    expect(out).toMatch(/truncated: output was \d+ chars \(limit 200\)/);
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
