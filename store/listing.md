# Chrome Web Store listing: copy/paste source

## Store listing

**Name:** Devin Chrome Extension (from manifest)

**Summary (from manifest):** Let your local Devin agent read pages, click, type and fill forms in your browser. Unofficial; not affiliated with Cognition.

**Category:** Developer Tools  **Language:** English

**Homepage:** https://github.com/kaili-yang/Devin-Chrome-Extension

**Description:**

Devin Chrome Extension lets the Devin agent running on your computer use your browser: test the web app you are building,
fill in forms, look things up on sites you are signed in to, and debug pages with screenshots, console and network logs.

Devin Chrome Extension is an independent open-source project. It is not made, endorsed or supported by Cognition (the maker of Devin)
or Google (the maker of Chrome). "Devin" and "Chrome" say which agent and browser it works with.

REQUIRES A LOCAL HELPER (macOS or Linux, Node.js 22+)
The extension does nothing on its own. Install the open-source helper from the homepage:
git clone https://github.com/kaili-yang/Devin-Chrome-Extension && cd Devin-Chrome-Extension
pnpm install && pnpm build
node dist/host/cli.js install --register --extension-id <the id shown on the extension's setup page>

YOUR DATA
When the agent uses a tab, Devin Chrome Extension reads page content, screenshots, addresses, console and network logs, and passes
them through the local helper to the agent. The agent normally sends what it reads to its AI model service on the
internet. The Devin Chrome Extension developer receives nothing. You must accept this in the extension before it turns on.

CHAT SIDE PANEL (optional, off until you turn it on)
Chat with Devin next to the page and share the current tab with one click. It starts the Devin CLI on your computer,
restricted to the browser tools. It has its own notice that explains the limits and the remaining risk.

WHAT YOUR AGENT CAN DO
• Open pages, go back and forward, manage its own tabs
• Read page structure and text, find elements, take screenshots
• Click, type, press shortcuts, scroll, drag
• Fill forms and upload files you allow; upload a screenshot
• Read console messages and network requests; run JavaScript only if you turn it on
• Record a GIF of what it did, run shortcuts you saved, and ask you to approve a plan
• Work with the browser profile you choose when several are connected

YOU STAY IN CONTROL
• The agent works only in its own "Devin Chrome Extension" tab group (those tabs share your sign-ins)
• You are asked before it uses a new website
• A bar on the page shows when it is in control, with a Stop button
• Pause and Blocked sites in the popup
• confirm and leave-page dialogs are cancelled, never accepted for you
• Common secrets are hidden in form fields and logs (best effort; screenshots and page text are not filtered)

While the agent is in control, Chrome shows its "started debugging this browser" banner.

**Screenshots (1280×800):** store/assets/screenshot-1.png, screenshot-2.png, screenshot-3.png
**Small promo tile (440×280):** store/assets/promo-small.png
**Icon:** from the package (icons/icon128.png, 96 px artwork with 16 px transparent padding)

## Privacy practices

**Single purpose:**
Let an AI agent running on the user's own computer operate browser tabs, at the user's request, whether the request is
made in the agent's terminal or in the extension's chat panel.

**Permission justifications:**
- `nativeMessaging`: the only link to the local helper that relays the agent's requests and the results.
- `debugger`: screenshots, trusted mouse and keyboard input, console and network logs, dialog handling, blocking
  requests to sites the user blocked, and (only if the user enables it) running JavaScript, in controlled tabs.
- `tabs`: read the address of every tab in the agent's group. The blocked-sites list and per-site approval depend on it
  even when the user limits the extension's site access; without it some tabs have no readable address.
- `tabGroups`: create the per-session tab group that limits which tabs the agent may use.
- `scripting`: call the page-reading and form-filling functions and show the in-page Stop bar in controlled tabs.
- `sidePanel`: the optional chat panel next to the page.
- `storage`: consent, settings, allowed and blocked sites, shortcuts, browser name, per-session approvals.
- `alarms`: reconnect to the local helper if the connection drops.
- Host permission `<all_urls>` and content scripts on all sites: the user can ask the agent to work on any website, so
  the element reader and Stop bar must be available on any page. They are dormant: they define functions and read or
  change nothing until the extension calls them for a tab the agent controls, after consent. By default the user is
  asked before each new site.

**Remote code:** Choose **Yes** and explain: "The optional javascript_tool, off by default and enabled by the user,
evaluates JavaScript supplied by the user's local agent in a controlled tab through the Chrome Debugger API
(Runtime.evaluate). All extension code is in the package; nothing is loaded from a server."
(The MV3 policy allows remote logic through the Debugger API; check the wording of the dashboard field when submitting.)

**Data usage:** declare every category the extension can read from a page the agent uses: website content, web history,
user activity, authentication information, personal communications, personally identifiable information, financial and
payment information, health information. (Check the labels in the dashboard; they were not verified here.)
Certify: not sold; not used or transferred for unrelated purposes; not used for creditworthiness or lending.

**Privacy policy URL:** https://github.com/kaili-yang/Devin-Chrome-Extension/blob/main/PRIVACY.md
(Works only once the repository is public.)

## Test instructions (paste into the dashboard)

See store/reviewer-notes.md.

## Distribution
Visibility: Public. Regions: all.
