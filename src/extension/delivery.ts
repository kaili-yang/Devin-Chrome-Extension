/**
 * Chrome acknowledges Input.dispatchMouseEvent even when the page never receives the event, so a click
 * is confirmed from inside the page. Nothing is retried: repeating a click could submit twice.
 */

declare global {
  var __devinChromeExtClick: { seen: boolean } | undefined;
}

/**
 * Start watching for a press at (x, y). The returned check resolves to false only when the same
 * document is still there and saw nothing; whenever that cannot be told, it resolves to true.
 */
export async function watchClick(tabId: number, x: number, y: number): Promise<() => Promise<boolean>> {
  const run = <A extends unknown[], R>(func: (...a: A) => R, args: A) =>
    chrome.scripting.executeScript({ target: { tabId }, func, args }).then(
      (r) => r[0]?.result as Awaited<R> | undefined,
      () => undefined,
    );

  const armed = await run(
    (px: number, py: number) => {
      let el = document.elementFromPoint(px, py);
      while (el?.shadowRoot) {
        const inner = el.shadowRoot.elementFromPoint(px, py);
        if (!inner || inner === el) break;
        el = inner;
      }
      // Events inside a frame never reach this document.
      if (el && /^(IFRAME|FRAME|OBJECT|EMBED)$/.test(el.tagName)) return false;
      const state = { seen: false };
      globalThis.__devinChromeExtClick = state;
      for (const type of ['pointerdown', 'mousedown']) {
        addEventListener(type, () => (state.seen = true), { capture: true, once: true });
      }
      return true;
    },
    [x, y],
  );
  if (!armed) return async () => true;
  // undefined means a new document (the click navigated) or a page that can no longer be scripted.
  return async () => (await run(() => globalThis.__devinChromeExtClick?.seen, [])) !== false;
}
