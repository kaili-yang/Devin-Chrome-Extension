/** Translate xdotool-style key strings ("ctrl+a", "Enter", "Tab Tab") into CDP Input.dispatchKeyEvent params. */

export const MODIFIER_BITS = { alt: 1, ctrl: 2, meta: 4, shift: 8 } as const;
type Modifier = keyof typeof MODIFIER_BITS;

const MODIFIER_ALIASES: Record<string, Modifier> = {
  alt: 'alt', option: 'alt', opt: 'alt',
  ctrl: 'ctrl', control: 'ctrl',
  meta: 'meta', cmd: 'meta', command: 'meta', super: 'meta', win: 'meta', windows: 'meta',
  shift: 'shift',
};

interface KeyDef {
  key: string;
  code: string;
  keyCode: number;
  text?: string;
}

const NAMED: Record<string, KeyDef> = {
  enter: { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' },
  return: { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' },
  tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
  escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
  esc: { key: 'Escape', code: 'Escape', keyCode: 27 },
  backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
  delete: { key: 'Delete', code: 'Delete', keyCode: 46 },
  del: { key: 'Delete', code: 'Delete', keyCode: 46 },
  insert: { key: 'Insert', code: 'Insert', keyCode: 45 },
  space: { key: ' ', code: 'Space', keyCode: 32, text: ' ' },
  up: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
  down: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
  left: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
  right: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
  arrowup: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
  arrowdown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
  arrowleft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
  arrowright: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
  home: { key: 'Home', code: 'Home', keyCode: 36 },
  end: { key: 'End', code: 'End', keyCode: 35 },
  pageup: { key: 'PageUp', code: 'PageUp', keyCode: 33 },
  page_up: { key: 'PageUp', code: 'PageUp', keyCode: 33 },
  pagedown: { key: 'PageDown', code: 'PageDown', keyCode: 34 },
  page_down: { key: 'PageDown', code: 'PageDown', keyCode: 34 },
};
for (let i = 1; i <= 12; i++) NAMED[`f${i}`] = { key: `F${i}`, code: `F${i}`, keyCode: 111 + i };

const PUNCTUATION: Record<string, [string, number]> = {
  '-': ['Minus', 189], '=': ['Equal', 187], '[': ['BracketLeft', 219], ']': ['BracketRight', 221],
  '\\': ['Backslash', 220], ';': ['Semicolon', 186], "'": ['Quote', 222], ',': ['Comma', 188],
  '.': ['Period', 190], '/': ['Slash', 191], '`': ['Backquote', 192],
};

/** Editing shortcuts need explicit CDP commands; synthetic key events alone do not trigger them on macOS. */
const COMMANDS: Record<string, string> = {
  a: 'selectAll', c: 'copy', v: 'paste', x: 'cut', z: 'undo', y: 'redo',
};

export interface KeyEventParams {
  key: string;
  code: string;
  windowsVirtualKeyCode: number;
  modifiers: number;
  text?: string;
  commands?: string[];
}

function keyDef(name: string, shift: boolean): KeyDef | null {
  const lower = name.toLowerCase();
  if (NAMED[lower]) return NAMED[lower]!;
  if (name.length !== 1) return null;
  if (/[a-z]/i.test(name)) {
    const upper = name.toUpperCase();
    const key = shift || name !== lower ? upper : lower;
    return { key, code: `Key${upper}`, keyCode: upper.charCodeAt(0), text: key };
  }
  if (/[0-9]/.test(name)) return { key: name, code: `Digit${name}`, keyCode: name.charCodeAt(0), text: name };
  const p = PUNCTUATION[name];
  if (p) return { key: name, code: p[0], keyCode: p[1], text: name };
  return { key: name, code: '', keyCode: 0, text: name };
}

/** Parse one chord such as "ctrl+shift+t". Throws on unknown keys. */
export function parseChord(chord: string): KeyEventParams {
  // Allow "+" itself as the final key: "ctrl++".
  const parts = chord.endsWith('++') ? [...chord.slice(0, -2).split('+'), '+'] : chord.split('+');
  const keyName = parts.pop();
  if (!keyName) throw new Error(`Empty key in "${chord}"`);
  let modifiers = 0;
  const held: Modifier[] = [];
  for (const m of parts) {
    const mod = MODIFIER_ALIASES[m.toLowerCase()];
    if (!mod) throw new Error(`Unknown modifier "${m}" in "${chord}"`);
    modifiers |= MODIFIER_BITS[mod];
    held.push(mod);
  }
  // A bare modifier ("shift") is a key press of its own.
  const bareMod = MODIFIER_ALIASES[keyName.toLowerCase()];
  if (bareMod) {
    const names: Record<Modifier, [string, string, number]> = {
      alt: ['Alt', 'AltLeft', 18], ctrl: ['Control', 'ControlLeft', 17], meta: ['Meta', 'MetaLeft', 91], shift: ['Shift', 'ShiftLeft', 16],
    };
    const [key, code, kc] = names[bareMod];
    return { key, code, windowsVirtualKeyCode: kc, modifiers: modifiers | MODIFIER_BITS[bareMod] };
  }
  const def = keyDef(keyName, held.includes('shift'));
  if (!def) throw new Error(`Unknown key "${keyName}" in "${chord}"`);
  const params: KeyEventParams = { key: def.key, code: def.code, windowsVirtualKeyCode: def.keyCode, modifiers };
  const commandMod = held.includes('ctrl') || held.includes('meta');
  if (def.text && !commandMod && !held.includes('alt')) params.text = def.text;
  if (commandMod) {
    const cmd = def.key.length === 1 ? COMMANDS[def.key.toLowerCase()] : undefined;
    if (cmd) params.commands = [held.includes('shift') && cmd === 'undo' ? 'redo' : cmd];
  }
  return params;
}

/** "Tab Tab ctrl+a" → three chords. */
export function parseKeys(text: string): KeyEventParams[] {
  const chords = text.trim().split(/\s+/).filter(Boolean);
  if (!chords.length) throw new Error('No keys given');
  return chords.map(parseChord);
}

export function parseModifiers(mods: string | undefined): number {
  if (!mods) return 0;
  let bits = 0;
  for (const m of mods.split('+')) {
    const mod = MODIFIER_ALIASES[m.trim().toLowerCase()];
    if (!mod) throw new Error(`Unknown modifier "${m}"`);
    bits |= MODIFIER_BITS[mod];
  }
  return bits;
}
