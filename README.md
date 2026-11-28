# Devin-Chrome-Extension

Let the Devin agent on your computer drive your own Chrome: open pages, read them, click, type, fill forms, upload
files, read the console and network, take screenshots and record GIFs. It works in your real browser, so it is already
signed in wherever you are.

**Status:** version 0.1.0, submitted to the Chrome Web Store and waiting for review. The helper program is installed from source (below).
**Requirements:** macOS or Linux, Chrome or another Chromium browser (Chrome 116+), Node.js 22+, pnpm, and the Devin CLI.

> Independent open-source project. Not made, endorsed or supported by [Cognition](https://cognition.com), the maker of
> Devin, or by Google, the maker of Chrome.

```
Devin ──stdio/MCP──▶ devin-chrome-extension mcp ──unix socket──▶ devin-chrome-extension native-host ──native messaging──▶ extension ──CDP / chrome.*──▶ tabs
```

- **MCP server** (`devin-chrome-extension mcp`): Devin starts one per session. It exposes the tools and forwards calls.
- **Native host** (`devin-chrome-extension native-host`): Chrome starts it when the extension connects. It listens on
  `~/.local/state/devin-chrome-extension/run/<pid>.sock` (0600) and serves any number of sessions. Calls over 1 MB are sent in pieces.
- **Extension** (MV3): `chrome.debugger` for input, screenshots and logs; dormant content scripts for the element tree,
  form filling and the Stop bar.

## Setup

1. Get the code, build it, and register the helper with your browsers and with Devin:

   ```bash
   git clone https://github.com/kaili-yang/Devin-Chrome-Extension
   cd Devin-Chrome-Extension
   pnpm install && pnpm build
   node dist/host/cli.js install --register
   ```

   `--register` runs `devin mcp add -s user devin-chrome-extension` for you. The helper runs from this folder with the Node.js binary you
   installed it with: after moving the folder or switching Node versions, run `install` again.
2. Open `chrome://extensions`, enable **Developer mode**, click **Load unpacked** and pick `dist/extension` (not
   `static/`).
3. A "Before you turn on" page opens. Read what is collected and where it goes, then accept. Until you do, the extension
   does not connect and refuses every call.
4. Check the chain, then start a new Devin session and ask something like *"open my staging site and check that the
   signup form works"*:

   ```bash
   node dist/host/cli.js doctor
   ```

   The first time the agent uses a website that is not on localhost, a window asks you to allow it.

The helper allows two extension ids: the unpacked build (`nilneddnppfiiemdobniijeookebeflm`, fixed by the manifest
`key`) and the Chrome Web Store build (`jkkbjjckalbkchkgkjmbnggengbhjihl`). For any other copy, pass `--extension-id <id>`
to `install`. If you installed the extension from the store, skip step 2.

**Upgrading from an earlier build:** build and run the install command again (it removes the old browser
registration), remove the old MCP server (`devin mcp remove tabrein`, or `devin mcp remove devin-chrome` for older
builds), reload the extension, accept the notice and restart Devin. Settings kept by the old helper in
`~/.local/state/tabrein` are no longer used.

**Uninstall:** `node dist/host/cli.js uninstall`, `devin mcp remove devin-chrome-extension`, remove the extension, and delete
`~/.local/state/devin-chrome-extension` if you do not want to keep saved screenshots and GIFs.

## Chat side panel

Talk to Devin from Chrome's side panel: click the toolbar icon, then **Open chat panel**. It is off until you accept its
notice. Press **Share this tab** to hand the page you are looking at to the conversation, then ask, for example, to test
a form or collect the rows of a list. It needs the Devin CLI installed and signed in (`devin auth login`); run
`install` again if you install the CLI later. The model is your Devin default unless you set one under **Settings** in
the panel.

How it works: the helper starts `devin acp` and gives it only the Devin Chrome Extension browser tools.

| Layer | What it does |
|---|---|
| Separate configuration | None of your allow rules, hooks, MCP servers or imports apply |
| Deny rules | Devin refuses shell commands, edits, writes, search, web fetch and subagents |
| Guard hook | Allows only the browser tools and reading Devin's own temp results. Devin's hooks fail open, so the hook command turns crashes and hangs into "block" |
| Startup check | The agent is not started unless the guard answers correctly |
| Watchdog | The agent is killed if the guard fails or anything outside the rule completes |
| Private folders | Settings, temp results and an empty working folder per conversation, removed afterwards |

**Remaining risk:** Devin enforces these limits itself. Deny rules alone do not stop its file reading tool, so that
protection rests on the guard hook. In testing, a deliberately faulty guard was bypassed with a `..` path, and the
watchdog ended the agent only after that one read. A bug in the guard or a change in a Devin release could expose files
your account can read. Use the panel on sites you trust. Using Devin from your terminal is not affected by any of this.

## Tools

| Tool | What it does |
|---|---|
| `tabs_context_mcp`, `tabs_create_mcp`, `tabs_close_mcp` | The session's tab group |
| `navigate` | URL, `back`, `forward` |
| `computer` | `screenshot`, `zoom` (with `scale`, `save_to_disk`), clicks, `hover`, drag, `type`, `key`, `scroll`, `scroll_to`, `wait` |
| `read_page` | Element tree with `ref_N`; `all` includes hidden elements, marked `(hidden)` |
| `find` | Keyword search over elements, top 20 |
| `form_input`, `file_upload` (10 MB), `upload_image` | Forms, local files, recent screenshots |
| `get_page_text`, `read_console_messages`, `read_network_requests` | Page text and logs (current domain only, secrets redacted) |
| `javascript_tool` | Evaluate JS (off until enabled in the popup) |
| `resize_window`, `browser_batch` | Window size; several calls at once |
| `gif_creator` | Record and export a GIF (last 60 frames) |
| `update_plan` | The user approves a plan and its sites at once |
| `shortcuts_list`, `shortcuts_execute` | Instructions saved in the options page |
| `list_connected_browsers`, `select_browser`, `switch_browser` | Choose a browser profile; with several connected you must choose. `DEVIN_CHROME_EXT_BROWSER=<deviceId>` presets it |

## Safety

- **Consent first**: until you accept the data use notice the extension does not connect and refuses every call.
- **Tab group isolation** separates *tabs*, not *data*: the agent's tabs share your cookies and sign-ins.
- **Per-site approval** (on by default): for the session, always, or no. Closing the window, no answer, or pause refuses.
  Exact hostnames; `localhost`, `*.localhost`, `127.0.0.1`, `[::1]` never ask. It covers the page in the tab, not frames
  it embeds or requests that JavaScript makes. Results are withheld if the tab moves elsewhere while being read. Each
  `devin-chrome-extension call` is its own session.
- **Stop bar** on controlled tabs pauses everything. It is hidden during screenshots and mouse input.
- **Time limit**: each call has 105 s in the extension, shared by everything in a batch. A call the MCP server gave up on
  is cancelled; a step already under way may still have happened.
- **Logs** are limited to the current domain; token-like values in addresses and console text are redacted (best effort).
- **Form redaction** is best effort. Screenshots, recordings and page text are not filtered.
- **Dialogs**: `alert` is closed; `confirm`, `prompt` and leave-page dialogs are cancelled.
- **Blocked sites** also stops requests from controlled tabs (not WebSockets; maybe not service workers).
- **Uploads** only from the MCP server's working directory or `DEVIN_CHROME_EXT_UPLOAD_DIRS`; hidden and key files are refused.
- **Saved images** go to `~/.local/state/devin-chrome-extension/outputs` (`DEVIN_CHROME_EXT_OUTPUT_DIR`), never over existing files.
- **Hidden windows**: attached tabs use focus emulation, so pages there think they are visible. A click the page does not
  report receiving fails and is not retried.
- **Untrusted pages** can try to steer the agent (prompt injection). Keep your agent's permission prompts on.
- Any program running as you can use the local socket, without your agent's permission prompts.

See the [privacy policy](PRIVACY.md). To report a problem, [open an issue](https://github.com/kaili-yang/Devin-Chrome-Extension/issues).

## Project layout

| Path | Contents |
|---|---|
| `src/shared/` | Wire protocol and tool schemas, used by both sides |
| `src/host/` | CLI, MCP server, native host, browser selection |
| `src/extension/` | Service worker, tool handlers, site approval, content scripts, extension pages |
| `static/` | Manifest, HTML pages, icons |
| `tests/unit/` | Vitest suites, including the service worker against a fake `chrome` API |
| `store/` | Chrome Web Store listing text, reviewer notes and images |

## Development

```bash
pnpm test && pnpm typecheck && pnpm build
node scripts/dev-chrome.mjs [--port 9333]    # separate Chrome profile with the extension (accept the notice there)
node scripts/smoke-mcp.mjs [url]             # through the real MCP stdio server
node scripts/package.mjs                     # Chrome Web Store zip
```

`dev-chrome.mjs` loads the extension over the DevTools pipe, because branded Chrome ignores `--load-extension`. Restart it
with a fresh profile after each build. Native host log: `~/.local/state/devin-chrome-extension/native-host.log`.

## Limits

- macOS and Linux only.
- `find` matches keywords; it does not understand free-form descriptions the way a language model would.
- No scheduled tasks, voice input or access from Devin Cloud sessions.
- The chat panel keeps no history of its own: closing it ends the conversation.
- `shortcuts_execute` hands the saved instructions to your agent; the extension does not run an agent itself.
- Cross-origin iframes are listed but not read. Only open shadow roots are walked.

## License

[MIT](LICENSE) © 2026 [kaili-yang](https://github.com/kaili-yang). Bundled third-party licences are in
`THIRD_PARTY_NOTICES.md` of each build.
