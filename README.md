# Devin for Chrome

Let Devin drive your own Chrome: open pages, read them, click, type, fill forms, upload files, read the
console and network, run JavaScript, take screenshots. It is the Devin counterpart of Claude in Chrome
(`claude --chrome`). Devin works in your real browser, so it is already signed in wherever you are.

```
Devin ──stdio/MCP──▶ devin-chrome mcp ──unix socket──▶ devin-chrome native-host ──native messaging──▶ extension ──CDP / chrome.*──▶ tabs
```

- **MCP server** (`devin-chrome mcp`): Devin starts one per session. It exposes the browser tools and forwards calls.
- **Native host** (`devin-chrome native-host`): Chrome starts it when the extension connects. It listens on
  `~/.local/state/devin-chrome/run/<pid>.sock` (0600) and passes calls from any number of Devin sessions to the extension.
  Every call carries an id, so parallel calls and parallel sessions work (Claude's local bridge allows one call at a time).
- **Extension** (MV3): runs each call through `chrome.debugger` (screenshots, trusted mouse/keyboard input, JS, console, network)
  and an isolated-world page script (accessibility tree, element refs, form filling, file upload).

## Setup

```bash
pnpm install
pnpm build
node dist/host/cli.js install --register   # native host for every Chromium browser found + `devin mcp add -s user devin-chrome`
```

Then open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked** and pick `dist/extension` (the built folder; `static/` only holds source files and will not load).
The extension id is always `nilneddnppfiiemdobniijeookebeflm` (fixed by the `key` in the manifest), which is the id the native host allows.
Click the toolbar icon to check the status, then run `node dist/host/cli.js doctor` to check every link in the chain.

Start a new Devin session and ask something like *"open my staging site and check that the signup form works"*.

## Tools

Names and parameters follow Claude in Chrome, so models that know those tools use these correctly.

| Tool | What it does |
|---|---|
| `tabs_context` | List the session's tabs; `createIfEmpty` opens a window with a blue **Devin** tab group |
| `tabs_create` / `tabs_close` | Open or close tabs inside the group |
| `navigate` | Go to a URL, or `back` / `forward`, and wait for the page to load |
| `computer` | `screenshot`, `zoom`, `left_click`/`right_click`/`double_click`/`triple_click`, `hover`, `left_click_drag`, `type`, `key`, `scroll`, `scroll_to`, `wait`; target a `ref` or a screenshot `coordinate` |
| `read_page` | Accessibility-style tree with `ref_N` element references (`filter: "interactive"`, `depth`, `ref_id`, `max_chars`) |
| `find` | Keyword search over elements ("email field", "submit button"), top 20 with refs |
| `form_input` | Set inputs, textareas, selects (by value or visible text), checkboxes, radios and contenteditable, with input/change events (works with React) |
| `file_upload` | Attach local files to `<input type="file">` (up to 700 KB in total) |
| `get_page_text` | Readable text of the page |
| `read_console_messages` / `read_network_requests` | What the tab logged and requested |
| `javascript_tool` | Evaluate JS in the page (top-level `await`, returns JSON) |
| `resize_window` | Resize the window |
| `browser_batch` | Several calls in one round trip, stops at the first error |

## Safety

- **Tab group isolation**: each Devin session gets its own tab group, and tools refuse any tab outside it. To share an existing tab, drag it into the group.
- **Popup controls**: **Pause** refuses all calls, and **Blocked sites** lists hosts Devin may not open or touch (subdomains included).
- Password, one-time-code and credit-card field values show as `[value redacted]` in `read_page`. JS dialogs are accepted automatically and logged, so they cannot block the page.
- Devin's own permission prompts still apply to every MCP tool call.
- `chrome://` pages, the Web Store and other extensions' pages cannot be controlled (Chrome forbids it). If DevTools is open on a tab, the debugger cannot attach there.

## Development

```bash
pnpm test            # vitest: framing, native host ⇄ bridge mux, MCP server, a11y engine (jsdom), keys, installer
pnpm typecheck
pnpm build           # esbuild → dist/extension (unpacked extension) + dist/host/cli.js
node scripts/dev-chrome.mjs [--port 9333]    # separate Chrome profile with the extension loaded (see below)
node scripts/smoke-mcp.mjs [url]             # end-to-end through the real MCP stdio server
node dist/host/cli.js call navigate '{"url":"example.com"}'
node dist/host/cli.js call computer '{"action":"screenshot"}' --out /tmp/shot.jpg
```

`dev-chrome.mjs` loads the extension through the DevTools pipe (`Extensions.loadUnpacked`), because branded Chrome ignores
`--load-extension` since version 137. It also copies the native host manifest into the profile, because Chrome only looks inside the
`--user-data-dir` when one is given. Start it again after each build. Use a fresh profile (the default): an old profile can keep running a stale service worker.

Native host log: `~/.local/state/devin-chrome/native-host.log`.

## Limits (MVP)

- macOS and Linux only (Windows would need registry-based host registration and named pipes).
- `find` ranks by keywords; Claude uses a model for this.
- Cross-origin iframes are listed but not looked into. Shadow DOM is walked only when it is open.
- No GIF recording and no side-panel chat. Devin drives the browser; you do not chat inside it.
