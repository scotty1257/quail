import { describe, expect, it } from 'vitest';
import type { PieceKind } from '../src/model3d/part';
import { segmentHitsRect } from '../web/src/viewer/geometry';
import { idColor, pieceOfColor } from '../web/src/viewer/idcolor';
import { pieceAnchors, placeTags, tagSize } from '../web/src/viewer/labels';

/** An id picture `width`×`height`, top row first, painted by `paint(x, y)` (undefined: background). */
function picture(width: number, height: number, paint: (x: number, y: number) => [PieceKind, number] | undefined) {
  const pixels = new Uint8Array(4 * width * height);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const p = paint(x, y);
      if (p) pixels.set([...idColor(p[0], p[1]), 255], 4 * (y * width + x));
    }
  return pixels;
}

const nameAt = (pixels: Uint8Array, width: number, x: number, y: number) => {
  const i = 4 * (y * width + x);
  return pieceOfColor(pixels[i], pixels[i + 1], pixels[i + 2]);
};

describe('label anchors from the id picture', () => {
  it("puts an annulus's anchor on the ring, not in its hole", () => {
    // f1 is a ring around a hole of f7 (the hole's wall seen through it), as plate-hole's top face is at iso.
    const pixels = picture(80, 80, (x, y) => {
      const r = Math.hypot(x - 40, y - 40);
      if (r < 12) return ['face', 6];
      if (r < 36) return ['face', 0];
      return undefined;
    });
    const anchors = pieceAnchors(pixels, 80, 80);
    const f1 = anchors.find((a) => a.name === 'f1');
    expect(f1).toBeDefined();
    expect(nameAt(pixels, 80, f1!.x, f1!.y)).toBe('f1');
    for (const a of anchors) expect(nameAt(pixels, 80, a.x, a.y)).toBe(a.name);
  });

  it('leaves out a sliver one pixel wide, however long, from the anchors and their shares', () => {
    // f1 fills the picture but for a one-pixel line of f3 along a back edge, as a depth tie draws it.
    const pixels = picture(200, 40, (_x, y) => (y === 10 ? ['face', 2] : ['face', 0]));
    const names = pieceAnchors(pixels, 200, 40).map((a) => a.name);
    expect(names).toEqual(['f1']);
  });

  it('leaves out a face of only a few pixels', () => {
    const pixels = picture(60, 60, (x, y) => (x < 3 && y < 3 ? ['face', 4] : ['face', 0]));
    expect(pieceAnchors(pixels, 60, 60).map((a) => a.name)).toEqual(['f1']);
  });

  it('reports shares of the whole picture, largest first', () => {
    const pixels = picture(40, 20, (x) => (x < 30 ? ['face', 0] : ['face', 1]));
    const anchors = pieceAnchors(pixels, 40, 20);
    expect(anchors.map((a) => [a.name, a.share])).toEqual([
      ['f1', 0.75],
      ['f2', 0.25],
    ]);
  });

  it('keeps an edge, a line by nature, and anchors it at its pixel nearest the hint', () => {
    const pixels = picture(60, 30, (x, y) => (y === 15 && x >= 5 && x < 55 ? ['edge', 3] : ['face', 0]));
    const e4 = pieceAnchors(pixels, 60, 30, new Map([['e4', { x: 40, y: 12 }]])).find((a) => a.name === 'e4');
    expect(e4).toEqual(expect.objectContaining({ x: 40, y: 15 }));
  });
});

describe('placing tags', () => {
  it('nudges or drops a tag that would overlap a larger piece’s, and never leaves its own piece', () => {
    // Two faces side by side whose deepest points are a few pixels apart: their tags would collide.
    const pixels = picture(120, 60, (x) => (x < 60 ? ['face', 0] : ['face', 1]));
    const anchors = [
      { name: 'f1', x: 57, y: 30, share: 0.5 },
      { name: 'f2', x: 62, y: 30, share: 0.4 },
    ];
    const owns = (name: string, x: number, y: number) => nameAt(pixels, 120, x, y) === name;
    const tags = placeTags(anchors, owns, 120, 60, 1);
    expect(tags[0]).toEqual(expect.objectContaining({ name: 'f1', x: 57, y: 30 }));
    for (const t of tags) expect(owns(t.name, Math.round(t.x), Math.round(t.y))).toBe(true);
    for (const a of tags)
      for (const b of tags)
        if (a !== b) expect(Math.abs(a.x - b.x) * 2 < a.w + b.w && Math.abs(a.y - b.y) * 2 < a.h + b.h).toBe(false);
  });

  it('keeps every tag inside the picture', () => {
    const pixels = picture(100, 40, () => ['face', 0]);
    const tags = placeTags([{ name: 'f1', x: 1, y: 1, share: 1 }], () => true, 100, 40, 1);
    const { w, h } = tagSize('f1', 1);
    expect(tags).toHaveLength(1);
    expect(tags[0].x - w / 2).toBeGreaterThanOrEqual(0);
    expect(tags[0].y - h / 2).toBeGreaterThanOrEqual(0);
    expect(nameAt(pixels, 100, Math.round(tags[0].x), Math.round(tags[0].y))).toBe('f1');
  });

  it('drops a tag with no room on its piece rather than covering another', () => {
    const tags = placeTags(
      [
        { name: 'f1', x: 20, y: 10, share: 0.9 },
        { name: 'f2', x: 22, y: 10, share: 0.1 },
      ],
      (name, x) => (name === 'f1' ? true : x >= 20 && x <= 24),
      40,
      20,
      1,
    );
    expect(tags.map((t) => t.name)).toEqual(['f1']);
  });
});

describe('tags and leaders', () => {
  it('moves a tag off a leader that would run through it', () => {
    const anchors = [{ name: 'f1', x: 50, y: 30, share: 1 }];
    const leader = { x1: 0, y1: 30, x2: 100, y2: 30 };
    const [tag] = placeTags(anchors, () => true, 100, 60, 1, [], [leader]);
    expect(tag).toBeDefined();
    expect(segmentHitsRect(leader, { x: tag.x - tag.w / 2, y: tag.y - tag.h / 2, width: tag.w, height: tag.h })).toBe(
      false,
    );
    expect(placeTags(anchors, () => true, 100, 60, 1)[0]).toMatchObject({ x: 50, y: 30 });
  });
});
