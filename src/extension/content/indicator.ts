/**
 * "Devin is controlling this tab" bar with a Stop button. Injected into the isolated world of tabs the
 * debugger is attached to. It lives in a closed shadow root and is hidden from read_page (aria-hidden),
 * and the service worker hides it while taking screenshots or sending mouse input.
 */

export interface Indicator {
  setVisible(visible: boolean): void;
  remove(): void;
}

declare global {
  var __devinChromeExtIndicator: Indicator | undefined;
}

function mount(): HTMLElement {
  const host = document.createElement('devin-chrome-extension-indicator');
  host.setAttribute('aria-hidden', 'true');
  const root = host.attachShadow({ mode: 'closed' });
  // Built with DOM calls and a constructed stylesheet so that page CSP and Trusted Types do not apply.
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(`
    :host { all: initial; position: fixed; left: 50%; bottom: 12px; transform: translateX(-50%); z-index: 2147483647; }
    div { display: flex; align-items: center; gap: 10px; padding: 6px 6px 6px 14px; border-radius: 999px; white-space: nowrap;
          background: #1a73e8; color: #fff; font: 13px/1.4 system-ui, sans-serif; box-shadow: 0 4px 14px rgb(0 0 0 / 30%); }
    button { font: inherit; font-weight: 600; border: 0; border-radius: 999px; padding: 4px 14px; cursor: pointer; background: #fff; color: #1a73e8; }
  `);
  root.adoptedStyleSheets = [sheet];
  const bar = document.createElement('div');
  const label = document.createElement('span');
  label.textContent = 'Devin is controlling this tab';
  const stop = document.createElement('button');
  stop.type = 'button';
  stop.textContent = 'Stop';
  stop.title = 'Pause Devin in all tabs. Resume from the extension popup.';
  stop.addEventListener('click', (event) => {
    // Page scripts can synthesize clicks; only real input may press this.
    if (event.isTrusted) void chrome.runtime.sendMessage({ type: 'stop' });
  });
  bar.append(label, stop);
  root.append(bar);
  return host;
}

/** A content script on every page, so it must do nothing until the service worker asks. */
function create(): Indicator {
  let host: HTMLElement | null = null;
  return {
    setVisible(visible) {
      if (!visible && !host) return;
      host ??= mount();
      if (visible && !host.isConnected) document.documentElement.append(host);
      host.style.display = visible ? '' : 'none';
    },
    remove() {
      host?.remove();
      host = null;
    },
  };
}

globalThis.__devinChromeExtIndicator ??= create();
