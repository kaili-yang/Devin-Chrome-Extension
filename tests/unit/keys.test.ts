import { describe, expect, it } from 'vitest';
import { MODIFIER_BITS, parseChord, parseKeys, parseModifiers } from '../../src/extension/keys.js';

describe('keys', () => {
  it('parses named keys with text where applicable', () => {
    expect(parseChord('Enter')).toEqual({ key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, modifiers: 0, text: '\r' });
    expect(parseChord('Tab')).toMatchObject({ key: 'Tab', windowsVirtualKeyCode: 9, modifiers: 0 });
    expect(parseChord('Tab').text).toBeUndefined();
    expect(parseChord('ArrowDown').key).toBe('ArrowDown');
    expect(parseChord('F5')).toMatchObject({ key: 'F5', windowsVirtualKeyCode: 116 });
  });

  it('maps editing shortcuts to CDP commands and drops text', () => {
    const selectAll = parseChord('ctrl+a');
    expect(selectAll.modifiers).toBe(MODIFIER_BITS.ctrl);
    expect(selectAll.commands).toEqual(['selectAll']);
    expect(selectAll.text).toBeUndefined();
    expect(parseChord('cmd+shift+z').commands).toEqual(['redo']);
    expect(parseChord('cmd+shift+z').modifiers).toBe(MODIFIER_BITS.meta | MODIFIER_BITS.shift);
  });

  it('uppercases letters with shift', () => {
    expect(parseChord('shift+a')).toMatchObject({ key: 'A', code: 'KeyA', text: 'A' });
  });

  it('splits sequences and rejects unknown names', () => {
    expect(parseKeys('Tab Tab Enter').map((k) => k.key)).toEqual(['Tab', 'Tab', 'Enter']);
    expect(() => parseChord('hyper+a')).toThrow(/Unknown modifier/);
    expect(() => parseChord('NotAKey')).toThrow(/Unknown key/);
    expect(parseChord('ctrl++').key).toBe('+');
  });

  it('parses click modifiers', () => {
    expect(parseModifiers('shift+cmd')).toBe(MODIFIER_BITS.shift | MODIFIER_BITS.meta);
    expect(parseModifiers(undefined)).toBe(0);
  });
});
