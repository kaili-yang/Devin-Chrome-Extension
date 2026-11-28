# TabRein for Devin

Let the Devin agent on your computer drive your own Chrome: open pages, read them, click, type, fill forms, upload
files, read the console and network, take screenshots and record GIFs. It works in your real browser, so it is already
signed in wherever you are.

**Status:** version 0.1.0, not yet on the Chrome Web Store. Install it from source (below).
**Requirements:** macOS or Linux, Chrome or another Chromium browser (Chrome 116+), Node.js 22+, pnpm, and the Devin CLI.

> Independent open-source project. Not made, endorsed or supported by [Cognition](https://cognition.com), the maker of
> Devin. Its tool set is broadly modelled on Claude in Chrome's public tool interface; the code is original, and the
> project is not affiliated with Anthropic.

```
Devin ──stdio/MCP──▶ tabrein mcp ──unix socket──▶ tabrein native-host ──native messaging──▶ extension ──CDP / chrome.*──▶ tabs
```

- **MCP server** (`tabrein mcp`): Devin starts one per session. It exposes the tools and forwards calls.
- **Native host** (`tabrein native-host`): Chrome starts it when the extension connects. It listens on
  `~/.local/state/tabrein/run/<pid>.sock` (0600) and serves any number of sessions. Calls over 1 MB are sent in pieces.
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

   `--register` runs `devin mcp add -s user tabrein` for you. The helper runs from this folder with the Node.js binary you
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

The unpacked extension's id is always `nilneddnppfiiemdobniijeookebeflm` (fixed by the manifest `key`). A Chrome Web
Store build has another id: add it to `STORE_EXTENSION_IDS` in `src/shared/protocol.ts`, or pass `--extension-id <id>`
to `install`.

**Upgrading from "Devin for Chrome":** build and run the install command again (it removes the old browser
registration), run `devin mcp remove devin-chrome`, reload the extension, accept the notice and restart Devin.

**Uninstall:** `node dist/host/cli.js uninstall`, `devin mcp remove tabrein`, remove the extension, and delete
`~/.local/state/tabrein` if you do not want to keep saved screenshots and GIFs.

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
| `list_connected_browsers`, `select_browser`, `switch_browser` | Choose a browser profile; with several connected you must choose. `TABREIN_BROWSER=<deviceId>` presets it |

## Differences from Claude in Chrome

- No cloud bridge, side panel chat, scheduled tasks or voice: those need a hosted service or an agent inside the extension.
- `find` matches keywords; it does not use a language model.
- No enterprise policies or server-side site reputation list; protection is your approvals and blocked list.
- `shortcuts_execute` returns the saved instructions to your agent; the extension does not run an agent itself.

## Safety

- **Consent first**: until you accept the data use notice the extension does not connect and refuses every call.
- **Tab group isolation** separates *tabs*, not *data*: the agent's tabs share your cookies and sign-ins.
- **Per-site approval** (on by default): for the session, always, or no. Closing the window, no answer, or pause refuses.
  Exact hostnames; `localhost`, `*.localhost`, `127.0.0.1`, `[::1]` never ask. It covers the page in the tab, not frames
  it embeds or requests that JavaScript makes. Results are withheld if the tab moves elsewhere while being read. Each
  `tabrein call` is its own session.
- **Stop bar** on controlled tabs pauses everything. It is hidden during screenshots and mouse input.
- **Time limit**: each call has 105 s in the extension, shared by everything in a batch. A call the MCP server gave up on
  is cancelled; a step already under way may still have happened.
- **Logs** are limited to the current domain; token-like values in addresses and console text are redacted (best effort).
- **Form redaction** is best effort. Screenshots, recordings and page text are not filtered.
- **Dialogs**: `alert` is closed; `confirm`, `prompt` and leave-page dialogs are cancelled.
- **Blocked sites** also stops requests from controlled tabs (not WebSockets; maybe not service workers).
- **Uploads** only from the MCP server's working directory or `TABREIN_UPLOAD_DIRS`; hidden and key files are refused.
- **Saved images** go to `~/.local/state/tabrein/outputs` (`TABREIN_OUTPUT_DIR`), never over existing files.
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
with a fresh profile after each build. Native host log: `~/.local/state/tabrein/native-host.log`.

## Limits

- macOS and Linux only.
- Cross-origin iframes are listed but not read. Only open shadow roots are walked.

## License

[MIT](LICENSE) © 2026 [kaili-yang](https://github.com/kaili-yang). Bundled third-party licences are in
`THIRD_PARTY_NOTICES.md` of each build.
