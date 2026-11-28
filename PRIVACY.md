# Privacy Policy: Devin Chrome Extension

_Last updated: 2026-11-27_

Devin Chrome Extension is a browser extension, with a helper program on your computer, that lets an AI agent running on
that computer (such as the Devin CLI) control tabs in your browser at your request. It is an independent open-source
project by [kaili-yang](https://github.com/kaili-yang). It is not made, endorsed or supported by Cognition or Google.

The extension does nothing until you accept the data use notice it shows after installation. You can withdraw that
agreement on the same page at any time.

## What it collects

When your agent uses a tab, Devin Chrome Extension reads:

- **Website content**: text and structure of the page, form fields and their values, screenshots and GIF recordings.
  Depending on the page, this can include personally identifiable information, personal communications, and financial,
  health or other sensitive information.
- **Web activity**: addresses and titles of the controlled tabs, their network requests (method, address, status,
  type) and console messages, and the actions performed (clicks, typing, scrolling).
- **Authentication information that appears on pages or in logs**: for example tokens in an address or a log line.
- **Files you let it upload**, read by the helper program from folders you allow.

## Where the data goes

1. From the extension to the Devin Chrome Extension helper program on your computer, over Chrome native messaging and a unix socket
   that only your user account can open.
2. From the helper to the agent you started.
3. **Your agent normally sends what it reads to its AI model service over the internet.** Devin Chrome Extension does not control
   that; the agent provider's terms and privacy policy apply. For Devin, see Cognition's privacy policy.

The Devin Chrome Extension developer receives none of this data. The extension and helper send nothing to any server of their own and
contain no analytics, telemetry or advertising. Web pages you or your agent visit, and uploads you ask for, are
ordinary network traffic to those sites.

## The chat side panel (optional)

The panel is off until you accept its own notice. When you send a message, the helper starts the Devin CLI on your
computer under your Devin account:

- What you type, and what the agent reads with the browser tools, goes to Devin and from there to its AI model service
  on the internet. It uses your Devin quota.
- A tab is shared with the conversation only when you press **Share this tab**; its site is then allowed for that
  conversation. Other sites ask as usual.
- Devin Chrome Extension runs Devin with a separate configuration that allows only the browser tools. Devin's permission rules deny
  running commands and changing files. A second check blocks reading your files, and the conversation is ended if
  anything else runs. **These limits are enforced by Devin. If the file check failed or had a flaw, Devin could read
  files your account can open, possibly including saved sign-in keys, before the conversation is ended.**
- Devin Chrome Extension creates a private folder for each conversation (settings and temporary results, which can contain page
  content) and removes it when the conversation ends. **The Devin CLI keeps its own logs and conversation history on
  your computer** (under `~/.local/share/devin`); Devin Chrome Extension does not manage or delete them.

## What is stored on your computer

- Extension storage (`chrome.storage.local`): your agreement, settings, lists of always-allowed and blocked sites, saved
  shortcuts, whether the chat panel is on and which model it uses, and a random identifier and name for this browser
  profile. Chat messages are shown in the panel only while it is open.
- Session storage: which tab group belongs to which agent session and which sites you allowed or refused in it. Chrome
  clears it when the browser closes.
- Memory only: console and network logs of controlled tabs (cleared when a tab moves to another domain or closes),
  screenshots kept for up to five minutes so they can be uploaded, and GIF recording frames.
- Files: GIF exports, and screenshots saved on request, are written to `~/.local/state/devin-chrome-extension/outputs` (or the folder
  you set). They stay until you delete them.
- A diagnostic log of the helper (`~/.local/state/devin-chrome-extension/native-host.log`: connection events, session identifiers and
  browser name; no page content), reset when it exceeds 1 MB.

Uninstalling the extension removes its browser storage. To remove the helper's files, run `devin-chrome-extension uninstall` and
delete `~/.local/state/devin-chrome-extension`.

## Your controls

- The agent can use only tabs in its own tab group. Those tabs share your cookies and sign-ins.
- By default you are asked before each new website (local development servers excepted). Approval covers the page in
  the tab, not everything that page embeds or requests.
- A bar on controlled pages has a **Stop** button. **Pause** and **Blocked sites** are in the extension popup.
  Blocking does not cover WebSocket connections and may not cover service-worker requests.
- Running JavaScript is off until you turn it on. When on, it can read anything the page can.
- Devin Chrome Extension hides the values of password, one-time-code, payment-card and other secret-looking form fields, and common
  token formats in network addresses and console messages. **This is best effort.** Screenshots, recordings, page text
  and unusual secret formats are not filtered.

## Limited Use

Devin Chrome Extension's use of information obtained through the browser complies with the
[Chrome Web Store User Data Policy](https://developer.chrome.com/docs/webstore/program-policies/policies), including
the Limited Use requirements. User data is used only to provide the extension's single purpose: letting the agent you
run act in your browser as you request. It is not sold, not used or transferred for advertising, not used to determine
creditworthiness or for lending, and not read by the developer. It is transferred only as needed to provide that
purpose (to the local helper and the agent you run), as described above.

## Changes

If what is collected or where it goes changes, the extension shows the notice again and stays off until you accept.

## Contact

Open an issue at https://github.com/kaili-yang/Devin-Chrome-Extension/issues
