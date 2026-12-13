import { describe, expect, it } from 'vitest';
import type { PieceKind } from '../src/model3d/part';
import { idColor, nearestOfKind, pieceOfColor, visibleFrom } from '../web/src/viewer/idcolor';

const KINDS: [PieceKind, string][] = [
  ['face', 'f'],
  ['edge', 'e'],
  ['vertex', 'v'],
];

/** An RGBA strip of pixels, each a piece's id colour or undefined for the background. */
function strip(pieces: ([PieceKind, number] | undefined)[]): Uint8Array {
  const out = new Uint8Array(4 * pieces.length);
  pieces.forEach((p, i) => {
    if (p) out.set([...idColor(p[0], p[1]), 255], 4 * i);
  });
  return out;
}

describe('piece id colours', () => {
  it('idColor and pieceOfColor round-trip 1, 255, 256 and 65 536 for each kind', () => {
    for (const [kind, letter] of KINDS)
      for (const index of [0, 1, 255, 256, 65_536]) {
        const [r, g, b] = idColor(kind, index);
        expect([r, g, b].every((c) => Number.isInteger(c) && c >= 0 && c <= 255)).toBe(true);
        expect(r + g + b).toBeGreaterThan(0);
        expect(pieceOfColor(r, g, b)).toBe(`${letter}${index + 1}`);
      }
  });

  it('gives different kinds with the same index different colours', () => {
    const colours = KINDS.map(([kind]) => idColor(kind, 7).join());
    expect(new Set(colours).size).toBe(3);
  });

  it('reads the background as no piece', () => {
    expect(pieceOfColor(0, 0, 0)).toBeUndefined();
  });

  it('visibleFrom counts shares and ignores background', () => {
    const pixels = strip([['face', 0], ['face', 0], ['edge', 1], undefined]);
    expect(visibleFrom(pixels, 4, 1)).toEqual([
      { name: 'f1', share: 0.5 },
      { name: 'e2', share: 0.25 },
    ]);
  });

  it('visibleFrom puts the largest share first', () => {
    const pixels = strip([
      ['face', 2],
      ['face', 4],
      ['face', 4],
      ['face', 4],
    ]);
    expect(visibleFrom(pixels, 2, 2).map((v) => v.name)).toEqual(['f5', 'f3']);
  });

  it('nearestOfKind finds the closest pixel of a kind within the radius, and nothing past it', () => {
    // A 5×1 strip: a face under the point, an edge two pixels to the right.
    const pixels = strip([
      ['face', 0],
      ['face', 0],
      ['face', 0],
      ['face', 0],
      ['edge', 8],
    ]);
    expect(nearestOfKind(pixels, 5, 1, 2, 0, 'edge', 3)).toBe('e9');
    expect(nearestOfKind(pixels, 5, 1, 2, 0, 'face', 3)).toBe('f1');
    expect(nearestOfKind(pixels, 5, 1, 0, 0, 'edge', 3)).toBeUndefined();
    expect(nearestOfKind(pixels, 5, 1, 2, 0, 'vertex', 3)).toBeUndefined();
  });
});
