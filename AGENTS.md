# Devin Chrome Extension

Chrome extension + MCP server that lets a local Devin agent control the user's Chrome. Unofficial: never present it as a Cognition product. See README.md for architecture.

## Layout
- `src/shared/` — wire protocol (`protocol.ts`) and the agent-facing tool schemas (`tools.ts`, zod). Used by host and extension; no Node/DOM APIs.
- `src/host/` — Node: `cli.ts` (mcp | native-host | install | uninstall | doctor | call), `nativeHost.ts` (stdio ⇄ unix-socket mux with id rewriting), `bridgeClient.ts` and `browsers.ts` (used by the MCP server), `mcpServer.ts`, `outputs.ts`, `install.ts`.
- `src/extension/` — MV3 service worker (`background.ts`), tool handlers (`tools.ts`), `cdp.ts` (chrome.debugger), `permissions.ts` (site approval), `sessions.ts` (tab group per session), `redact.ts`, `gif.ts`, `content/` (element engine and Stop bar), and the extension pages' scripts.
- `static/` — copied into `dist/extension` (load that in Chrome, never `static/`). The manifest `key` fixes the unpacked id `nilneddnppfiiemdobniijeookebeflm`.

## Commands
- `pnpm test` / `pnpm typecheck` / `pnpm build`. Run all three before finishing a change.
- CDP acknowledges mouse events the page never receives. On hidden pages each event takes ~5 s without `Emulation.setFocusEmulationEnabled`; `delivery.ts` confirms clicks.
- Live check: `pnpm build && node scripts/dev-chrome.mjs --port 9333` (background; set `DEVIN_CHROME_EXT_HOST_MANIFEST` and `DEVIN_CHROME_EXT_STATE_DIR` to keep tests away from the user's own registration; accept the data use notice in that profile), then `node scripts/smoke-mcp.mjs` or `node dist/host/cli.js call <tool> '<json>'` (`DEVIN_CHROME_EXT_SESSION=<id>` keeps one tab group across calls).
- Restart dev-chrome after each build and use a fresh profile: reusing one can keep a stale service worker.
- Native host log: `~/.local/state/devin-chrome-extension/native-host.log`.

## Conventions / gotchas
- Native host stdout is the native-messaging channel: never `console.log` in the native-host path.
- Host → extension frames are capped at 1 MB by Chrome (bigger calls are sent as chunks; file_upload is capped at 10 MB).
- `chrome.tabs.goBack` and `Page.navigateToHistoryEntry` skip agent-created history entries (history manipulation intervention); `navigate back` uses `history.back()` via CDP.
- `Runtime.enable` replays the page's console history, so the console buffer is cleared on every (re)attach.
- jsdom lacks `DataTransfer` and `isContentEditable`; keep the a11y engine tolerant of both.
- Safety checks live in `dispatch`/`targetTab`/`checkUrl` (tools.ts) and `CdpManager.applyPolicy` (cdp.ts); `tests/unit/extension.test.ts` covers them with a fake `chrome`.
- Only `alert` dialogs may be accepted automatically.
- Site approval lives in `permissions.ts`: anything that is not an explicit allow must refuse. A new tool that returns page data goes in `returnsPageData` (tools.ts) so its result is re-checked.
- Only extension pages may send settings or approval messages (`background.ts` checks `sender.url`); the in-page bar may send only `stop`.
- Live checks of approval: `*.localhost` never asks. `devin-chrome-extension call` is one session per command; use a long-lived MCP client to test session grants.
- Write original code, prompts and artwork; never copy them from other products.
- Data handling changes need a new `CONSENT_VERSION` (settings.ts), and matching updates to onboarding.html, PRIVACY.md and store/listing.md.
- Content scripts are on every page: they must stay dormant until the service worker calls them.
- Anything long-running must respect `ToolContext.deadline` and `signal`.
- Side panel agent (`src/host/agent/`, `chatRelay.ts`): treat `guard.ts`, `lockdown.ts` and `session.ts` as security code. Devin's hooks fail open and its deny rules do not cover the read tool; never drop the guard, the fail-closed wrapper, the preflight or the watchdog, and re-run a live breakout test after a Devin CLI upgrade. Verify by effects (files, site requests), not by what the model says, and check that forbidden tools were actually attempted.
- Live agent tests must find only their own `devin acp` processes (by working directory): the user's Devin app runs its own.
- Dependency policy: `minimumReleaseAge` in `pnpm-workspace.yaml` must not be relaxed.
