/** Service-worker side of the on-page indicator. Failures are ignored: some pages cannot be scripted. */

async function call(tabId: number, method: 'setVisible' | 'remove', visible = true): Promise<void> {
  await chrome.scripting
    .executeScript({
      target: { tabId },
      func: (m: 'setVisible' | 'remove', v: boolean) => {
        if (m === 'remove') globalThis.__devinChromeExtIndicator?.remove();
        else globalThis.__devinChromeExtIndicator?.setVisible(v);
      },
      args: [method, visible],
    })
    .catch(() => {});
}

export async function showIndicator(tabId: number): Promise<void> {
  await chrome.scripting.executeScript({ target: { tabId }, files: ['content/indicator.js'] }).catch(() => {});
  await call(tabId, 'setVisible', true);
}

export const hideIndicator = (tabId: number): Promise<void> => call(tabId, 'remove');

/** Keep the bar out of screenshots and out of the way of the agent's own clicks. */
export async function withoutIndicator<T>(tabId: number, work: () => Promise<T>): Promise<T> {
  await call(tabId, 'setVisible', false);
  try {
    return await work();
  } finally {
    await call(tabId, 'setVisible', true);
  }
}
