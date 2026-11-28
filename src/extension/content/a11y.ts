import { createA11yApi, type A11yApi } from './a11yCore.js';

declare global {
  var __devinChromeExt: A11yApi | undefined;
}

// Injected on demand; keep the first instance so refs survive repeated injections into the same document.
globalThis.__devinChromeExt ??= createA11yApi(document);
