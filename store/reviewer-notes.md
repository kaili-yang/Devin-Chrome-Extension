# Test instructions for review

No account, sign-in or AI service is needed: the included command-line tool plays the role of the agent.
Requires macOS or Linux, Node.js 22+, pnpm.

1. Install the extension. A "Before you turn on" page opens. Note the extension id shown under Setup.
2. In a terminal:

       git clone https://github.com/kaili-yang/Devin-Chrome-Extension && cd Devin-Chrome-Extension
       pnpm install && pnpm build
       node dist/host/cli.js install --extension-id <extension id>

3. Before agreeing, nothing connects: `node dist/host/cli.js doctor` reports that no helper is running.
4. Click "I agree, turn Devin Chrome Extension on", then run `node dist/host/cli.js doctor`; every check should pass.
   (If not, restart Chrome.)
5. Run:

       node dist/host/cli.js call navigate '{"url":"https://example.com"}'

   A window asks whether the site may be used. Choose **Always allow this site** (each terminal command is its own
   session, so "this session" lasts for one command). A tab opens in a blue "Devin Chrome Extension" tab group.
6. Note the tabId printed, then run:

       node dist/host/cli.js call computer '{"action":"screenshot","tabId":<tabId>}' --out shot.jpg
       node dist/host/cli.js call read_page '{"tabId":<tabId>}'

7. The page shows "Devin is controlling this tab" with a **Stop** button. Press it: further commands are refused until
   you press Resume in the extension popup.
8. javascript_tool is refused until "Allow JavaScript" is ticked in the popup.

The `debugger` permission is what Chrome's "started debugging this browser" banner refers to.

## Optional: chat side panel

This part needs the Devin CLI and a Devin account, which the steps above do not. Without them the panel explains that
the CLI was not found and nothing else is affected. With them: toolbar icon, **Open chat panel**, accept the notice,
open any page, press **Share this tab**, and ask the agent to read it. The extension itself runs no remote code for the
panel: it exchanges chat text with the local helper over native messaging, and the agent's browser actions go through
the same fixed tools and approval rules described above.
