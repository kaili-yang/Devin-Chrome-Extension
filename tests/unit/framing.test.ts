import { describe, expect, it } from 'vitest';
import { FrameDecoder, encodeFrame } from '../../src/host/framing.js';

describe('framing', () => {
  it('round-trips a message with a little-endian length prefix', () => {
    const frame = encodeFrame({ hello: 'wörld' });
    expect(frame.readUInt32LE(0)).toBe(frame.length - 4);
    expect(new FrameDecoder().push(frame)).toEqual([{ hello: 'wörld' }]);
  });

  it('handles frames split across chunks and several frames per chunk', () => {
    const all = Buffer.concat([encodeFrame({ a: 1 }), encodeFrame({ b: 2 }), encodeFrame({ c: 'x'.repeat(1000) })]);
    const d = new FrameDecoder();
    const out: unknown[] = [];
    for (let i = 0; i < all.length; i += 7) out.push(...d.push(all.subarray(i, i + 7)));
    expect(out).toEqual([{ a: 1 }, { b: 2 }, { c: 'x'.repeat(1000) }]);
  });

  it('rejects absurd frame sizes', () => {
    const bad = Buffer.alloc(4);
    bad.writeUInt32LE(0xffffffff, 0);
    expect(() => new FrameDecoder().push(bad)).toThrow(/too large/);
  });
});
