# devin-chrome

Chrome extension + MCP server that lets Devin control the user's Chrome (Claude in Chrome counterpart). See README.md for architecture.

## Layout
- `src/shared/` — wire protocol (`protocol.ts`) and the agent-facing tool schemas (`tools.ts`, zod). Used by host and extension; no Node/DOM APIs.
- `src/host/` — Node: `cli.ts` (mcp | native-host | install | uninstall | doctor | call), `nativeHost.ts` (stdio ⇄ unix-socket mux with id rewriting), `bridgeClient.ts` (used by the MCP server), `mcpServer.ts`, `install.ts`.
- `src/extension/` — MV3 service worker (`background.ts`), `tools.ts` (all tool handlers), `cdp.ts` (chrome.debugger), `sessions.ts` (tab group per Devin session), `content/a11yCore.ts` (read_page/find/form_input engine, injected into the isolated world), `keys.ts`, `popup.ts`.
- `static/` — static files copied into `dist/extension` (load `dist/extension` in Chrome, never `static/`) (manifest with fixed `key` → id `nilneddnppfiiemdobniijeookebeflm`).

## Commands
- `pnpm test` / `pnpm typecheck` / `pnpm build`. Run all three before finishing a change.
- Live check: `pnpm build && node scripts/dev-chrome.mjs --port 9333` (background), then `node scripts/smoke-mcp.mjs` or `node dist/host/cli.js call <tool> '<json>'` (`DEVIN_CHROME_SESSION=<id>` keeps one tab group across calls).
- Restart dev-chrome after each build and use a fresh profile: reusing one can keep a stale service worker.
- Native host log: `~/.local/state/devin-chrome/native-host.log`.

## Conventions / gotchas
- Native host stdout is the native-messaging channel: never `console.log` in the native-host path.
- Host → extension frames are capped at 1 MB by Chrome (file_upload is capped at 700 KB of raw bytes for this reason).
- `chrome.tabs.goBack` and `Page.navigateToHistoryEntry` skip agent-created history entries (history manipulation intervention); `navigate back` uses `history.back()` via CDP.
- `Runtime.enable` replays the page's console history, so the console buffer is cleared on every (re)attach.
- jsdom lacks `DataTransfer` and `isContentEditable`; keep the a11y engine tolerant of both.
- Dependency policy: `minimumReleaseAge` in `pnpm-workspace.yaml` must not be relaxed.
