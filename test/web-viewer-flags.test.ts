import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { MAX_FLAG_TEXT } from '../src/model3d/scene';
import {
  type FlagBox,
  type FlagPin,
  flagAt,
  flagBoxesToAvoid,
  flagPins,
  layoutFlags,
  leaderEnd,
  outlineOf,
  wrapFlagText,
} from '../web/src/viewer/flaglayout';
import { placeTags } from '../web/src/viewer/labels';
import { FLAG_TEXT_LIMIT, FlagBar, flagSave } from '../web/src/views/FlagBar';

/** A monospace measure, as the canvas gives for the tags' font: 7 pixels a character. */
const measure = (text: string) => 7 * text.length;

const FRAME = { width: 1024, height: 768 };
/** A part in the middle of the snapshot, with room on both sides. */
const OUTLINE = { x: 312, y: 184, width: 400, height: 400 };

type Rect = { x: number; y: number; width: number; height: number };
const overlaps = (a: Rect, b: Rect) =>
  a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

function expectNoOverlap(boxes: FlagBox[]) {
  for (let i = 0; i < boxes.length; i++)
    for (let j = i + 1; j < boxes.length; j++)
      expect(overlaps(boxes[i].box, boxes[j].box), `#${boxes[i].id} and #${boxes[j].id}`).toBe(false);
}

function expectInside(boxes: FlagBox[], frame: { width: number; height: number }) {
  for (const { id, box } of boxes) {
    expect(box.x, `#${id}`).toBeGreaterThanOrEqual(0);
    expect(box.y, `#${id}`).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width, `#${id}`).toBeLessThanOrEqual(frame.width);
    expect(box.y + box.height, `#${id}`).toBeLessThanOrEqual(frame.height);
  }
}

const pin = (id: number, x: number, y: number, text = `note ${id}`, hidden = false): FlagPin => ({
  id,
  text,
  x,
  y,
  hidden,
});

describe('flag layout', () => {
  it('no two boxes overlap for 12 pins at the same point', () => {
    const pins = Array.from({ length: 12 }, (_, i) => pin(i + 1, 512, 384, 'a note of some length'));
    const boxes = layoutFlags(pins, FRAME, OUTLINE, measure);
    expect(boxes.map((b) => b.id).sort((a, b) => a - b)).toEqual(pins.map((p) => p.id));
    expectNoOverlap(boxes);
    for (const b of boxes) expect(b.pin).toEqual({ x: 512, y: 384 });
  });

  it('every box is inside the frame and outside the outline', () => {
    const pins = [pin(1, 320, 200), pin(2, 700, 580), pin(3, 500, 384, 'x '.repeat(50)), pin(4, 330, 570)];
    const boxes = layoutFlags(pins, FRAME, OUTLINE, measure);
    expect(boxes).toHaveLength(4);
    expectInside(boxes, FRAME);
    for (const b of boxes) expect(overlaps(b.box, OUTLINE), `#${b.id}`).toBe(false);
  });

  it("leaders on one side do not cross: boxes keep their pins' vertical order", () => {
    const pins = [pin(1, 400, 500), pin(2, 380, 300), pin(3, 390, 420), pin(4, 350, 250), pin(5, 360, 260)];
    const boxes = layoutFlags(pins, FRAME, OUTLINE, measure);
    const left = boxes.filter((b) => b.box.x + b.box.width <= OUTLINE.x);
    expect(left).toHaveLength(5);
    const byPin = [...left].sort((a, b) => a.pin.y - b.pin.y).map((b) => b.id);
    const byBox = [...left].sort((a, b) => a.box.y - b.box.y).map((b) => b.id);
    expect(byBox).toEqual(byPin);
  });

  it('puts each box on the side of the outline nearer its pin', () => {
    const boxes = layoutFlags([pin(1, 330, 300), pin(2, 690, 300)], FRAME, OUTLINE, measure);
    const one = boxes.find((b) => b.id === 1)!;
    const two = boxes.find((b) => b.id === 2)!;
    expect(one.box.x + one.box.width).toBeLessThanOrEqual(OUTLINE.x);
    expect(two.box.x).toBeGreaterThanOrEqual(OUTLINE.x + OUTLINE.width);
  });

  it('wraps at 28 characters and cuts after 4 lines with an ellipsis', () => {
    const text =
      'the wall of this hole is too thin to tap an M6 thread, so open it to M8 or move the hole inwards by 3 mm please, thanks';
    const lines = wrapFlagText(text);
    expect(lines).toHaveLength(4);
    for (const l of lines) expect(l.length).toBeLessThanOrEqual(28);
    expect(lines[3].endsWith('…')).toBe(true);
    expect(lines[0]).toBe('the wall of this hole is too');

    const [box] = layoutFlags([pin(3, 330, 300, text)], FRAME, OUTLINE, measure);
    expect(box.lines).toEqual(['#3', ...lines]);
  });

  it('keeps short text whole and breaks a word longer than 28 characters', () => {
    expect(wrapFlagText('chamfer 1 mm')).toEqual(['chamfer 1 mm']);
    const long = 'x'.repeat(40);
    expect(wrapFlagText(long)).toEqual(['x'.repeat(28), 'x'.repeat(12)]);
  });

  it('a hidden pin keeps hidden: true', () => {
    const boxes = layoutFlags([pin(1, 330, 300, 'seen'), pin(2, 340, 320, 'behind', true)], FRAME, OUTLINE, measure);
    expect(boxes.find((b) => b.id === 1)?.hidden).toBe(false);
    expect(boxes.find((b) => b.id === 2)?.hidden).toBe(true);
  });

  it('is the same for the same input', () => {
    const pins = Array.from({ length: 9 }, (_, i) => pin(i + 1, 300 + 50 * (i % 4), 200 + 40 * i, 'n'.repeat(5 * i)));
    expect(layoutFlags(pins, FRAME, OUTLINE, measure)).toEqual(layoutFlags(pins, FRAME, OUTLINE, measure));
  });

  it('keeps all 40 flags with their ids, using both sides, and keeps the text of the lowest ids', () => {
    const pins = Array.from({ length: 40 }, (_, i) => pin(i + 1, 700, 384, `flag number ${i + 1} on the right side`));
    const boxes = layoutFlags(pins, FRAME, OUTLINE, measure);
    expect(boxes.map((b) => b.id).sort((a, b) => a - b)).toEqual(pins.map((p) => p.id));
    for (const b of boxes) expect(b.lines[0]).toBe(`#${b.id}`);
    expectNoOverlap(boxes);
    expectInside(boxes, FRAME);
    for (const b of boxes) expect(overlaps(b.box, OUTLINE), `#${b.id}`).toBe(false);
    expect(boxes.some((b) => b.box.x + b.box.width <= OUTLINE.x)).toBe(true);
    // Not everything fits whole: on each side the highest ids give up their text first.
    expect(boxes.find((b) => b.id === 1)?.lines.length).toBeGreaterThan(1);
    for (const left of [true, false]) {
      const side = boxes.filter((b) => b.box.x + b.box.width <= OUTLINE.x === left);
      const whole = side.filter((b) => b.lines.length > 1).map((b) => b.id);
      const idOnly = side.filter((b) => b.lines.length === 1).map((b) => b.id);
      expect(whole.length).toBeGreaterThan(0);
      expect(idOnly.length).toBeGreaterThan(0);
      expect(Math.max(...whole)).toBeLessThan(Math.min(...idOnly));
    }
  });

  it('keeps 40 flags apart in a small pane, in more columns when one is not enough', () => {
    const frame = { width: 700, height: 300 };
    const outline = { x: 250, y: 50, width: 200, height: 200 };
    const pins = Array.from({ length: 40 }, (_, i) => pin(i + 1, 350, 150, 'short'));
    const boxes = layoutFlags(pins, frame, outline, measure);
    expect(boxes).toHaveLength(40);
    expectNoOverlap(boxes);
    expectInside(boxes, frame);
  });

  it('stacks boxes above and below the part when it fills the width of a tall pane', () => {
    const frame = { width: 400, height: 700 };
    const outline = { x: 0, y: 250, width: 400, height: 200 };
    const pins = [
      pin(1, 100, 300),
      pin(2, 300, 280, 'a longer note about this face'),
      pin(3, 200, 420),
      pin(4, 50, 440),
    ];
    const boxes = layoutFlags(pins, frame, outline, measure);
    expect(boxes).toHaveLength(4);
    expectInside(boxes, frame);
    expectNoOverlap(boxes);
    for (const b of boxes) expect(overlaps(b.box, outline), `#${b.id}`).toBe(false);
    // Pins in the upper half go above, the rest below, in their pins' order.
    const above = boxes.filter((b) => b.box.y + b.box.height <= outline.y).map((b) => b.id);
    expect(above.sort()).toEqual([1, 2]);
    const byPin = [...boxes].sort((a, b) => a.pin.y - b.pin.y).map((b) => b.id);
    expect([...boxes].sort((a, b) => a.box.y - b.box.y).map((b) => b.id)).toEqual(byPin);
    // A leader to a box above its pin meets the box's bottom edge, straight up from the pin.
    const one = boxes.find((b) => b.id === 1)!;
    expect(leaderEnd(one)).toEqual({ x: one.pin.x, y: one.box.y + one.box.height });
  });

  it("puts boxes in a band side by side in their pins' x order, so their leaders do not cross", () => {
    // A part seen from below in a snapshot: too wide to leave a box's width beside it, room below it.
    const outline = { x: 200, y: 100, width: 674, height: 470 };
    const pins = [
      pin(2, 512, 424, 'Hole wall: ream to 10H7'),
      pin(1, 512, 352, 'Lap the whole top face flat to Ra 0.8', true),
      pin(3, 300, 500),
    ];
    const boxes = layoutFlags(pins, FRAME, outline, measure);
    expectNoOverlap(boxes);
    expectInside(boxes, FRAME);
    for (const b of boxes) expect(overlaps(b.box, outline), `#${b.id}`).toBe(false);
    const below = boxes.filter((b) => b.box.y >= outline.y + outline.height);
    expect(below.map((b) => b.id).sort()).toEqual([1, 2, 3]);
    expect(new Set(below.map((b) => b.box.y)).size).toBe(1);
    const byX = [...below].sort((a, b) => a.box.x - b.box.x).map((b) => b.id);
    expect(byX).toEqual([3, 1, 2]);
  });

  it('keeps 40 flags apart in a tall pane whose part leaves too little room above and below', () => {
    const frame = { width: 400, height: 700 };
    const outline = { x: 0, y: 150, width: 400, height: 400 };
    const pins = Array.from({ length: 40 }, (_, i) => pin(i + 1, 200, 350, `note ${i + 1}`));
    const boxes = layoutFlags(pins, frame, outline, measure);
    expect(boxes).toHaveLength(40);
    for (const b of boxes) expect(b.lines[0]).toBe(`#${b.id}`);
    expectInside(boxes, frame);
    expectNoOverlap(boxes);
  });

  it('keeps boxes inside the frame when the part fills it', () => {
    const frame = { width: 500, height: 400 };
    const boxes = layoutFlags(
      [pin(1, 100, 100), pin(2, 400, 300)],
      frame,
      { x: -50, y: -50, width: 700, height: 600 },
      measure,
    );
    expectInside(boxes, frame);
    expectNoOverlap(boxes);
  });
});

describe('flag pins', () => {
  const frame = { width: 200, height: 100 };
  it('pins a seen piece at its anchor and a hidden one at its own point, clamped into the frame', () => {
    const pins = flagPins(
      [
        { id: 1, target: 'f1', text: 'a', at: { x: 50, y: 50 } },
        { id: 2, target: 'e4', text: 'b', at: { x: 150, y: 40 } },
        { id: 3, target: 'v2', text: 'c', at: { x: 400, y: -20 } },
      ],
      new Map([['f1', { x: 60, y: 45 }]]),
      frame,
    );
    expect(pins).toEqual([
      { id: 1, text: 'a', x: 60, y: 45, hidden: false },
      { id: 2, text: 'b', x: 150, y: 40, hidden: true },
      { id: 3, text: 'c', x: 200, y: 0, hidden: true },
    ]);
  });

  it('puts a pin with no point at the middle of the frame', () => {
    const [p] = flagPins([{ id: 1, target: 'f1', text: 'a', at: { x: Number.NaN, y: 3 } }], new Map(), frame);
    expect(p).toMatchObject({ x: 100, y: 50, hidden: true });
  });
});

describe('the outline of the part in an id picture', () => {
  it('is the box around every non-background pixel, in units of `unit` pixels', () => {
    const pixels = new Uint8Array(4 * 10 * 8);
    for (const [x, y] of [
      [2, 3],
      [7, 5],
    ])
      pixels.set([0, 0, 9, 255], 4 * (y * 10 + x));
    expect(outlineOf(pixels, 10, 8, 1)).toEqual({ x: 2, y: 3, width: 6, height: 3 });
    expect(outlineOf(pixels, 10, 8, 2)).toEqual({ x: 1, y: 1.5, width: 3, height: 1.5 });
  });

  it('is an empty box in the middle when nothing is drawn', () => {
    expect(outlineOf(new Uint8Array(4 * 10 * 8), 10, 8, 1)).toEqual({ x: 5, y: 4, width: 0, height: 0 });
  });
});

describe('finding and reaching a box', () => {
  const box: FlagBox = {
    id: 7,
    pin: { x: 400, y: 300 },
    box: { x: 100, y: 200, width: 80, height: 40 },
    hidden: false,
    lines: ['#7', 'x'],
  };
  it('names the flag whose box is under a point', () => {
    expect(flagAt([box], 120, 210)).toBe(7);
    expect(flagAt([box], 90, 210)).toBeUndefined();
  });

  it('ends a leader at the side of the box that faces the pin', () => {
    expect(leaderEnd(box)).toEqual({ x: 180, y: 220 });
    expect(leaderEnd({ ...box, pin: { x: 10, y: 0 } })).toEqual({ x: 100, y: 220 });
  });
});

describe('number tags and flag boxes share the picture', () => {
  it('places tags clear of the boxes, which are laid out first', () => {
    // The part fills the frame, so the boxes have to sit over it, where the numbers are.
    const frame = { width: 400, height: 300 };
    const boxes = layoutFlags(
      [pin(1, 20, 20, 'a note over the numbers'), pin(2, 380, 280, 'another')],
      frame,
      { x: 0, y: 0, width: 400, height: 300 },
      measure,
    );
    const scale = 2;
    // Each number's piece is just inside the bottom of a box, so its tag has to move off it.
    const anchors = boxes.map((b, i) => ({
      name: `f${i + 1}`,
      share: 0.5,
      x: (b.box.x + b.box.width / 2) * scale,
      y: (b.box.y + b.box.height) * scale - 4,
    }));
    const tags = placeTags(
      anchors,
      () => true,
      frame.width * scale,
      frame.height * scale,
      scale,
      flagBoxesToAvoid(boxes, scale),
    );
    expect(tags).toHaveLength(2);
    for (const t of tags)
      for (const b of boxes) {
        const box = {
          x: b.box.x * scale,
          y: b.box.y * scale,
          width: b.box.width * scale,
          height: b.box.height * scale,
        };
        expect(
          overlaps({ x: t.x - t.w / 2, y: t.y - t.h / 2, width: t.w, height: t.h }, box),
          `${t.name} #${b.id}`,
        ).toBe(false);
      }
    // Nor on the pins, which sit on their pieces where the numbers would go.
    for (const t of tags)
      for (const b of boxes)
        expect(Math.abs(t.x - b.pin.x * scale) * 2 >= t.w || Math.abs(t.y - b.pin.y * scale) * 2 >= t.h).toBe(true);
    // Without the boxes to avoid, the same tags would sit on them.
    expect(placeTags(anchors, () => true, frame.width * scale, frame.height * scale, scale)[0]).toMatchObject({
      x: anchors[0].x,
      y: anchors[0].y,
    });
  });
});

describe('the flag controls', () => {
  const bar = (props: Partial<Parameters<typeof FlagBar>[0]>) =>
    renderToStaticMarkup(
      createElement(FlagBar, {
        selection: [],
        editing: undefined,
        disabled: false,
        onEdit: () => {},
        onSave: () => {},
        onRemove: () => {},
        ...props,
      }),
    );
  const addFlag = (html: string) => /<button[^>]*>(?:(?!<\/button>).)*Add flag/s.exec(html)?.[0] ?? '';

  it('enables Add flag only with exactly one piece selected', () => {
    expect(addFlag(bar({ selection: [] }))).toMatch(/disabled/);
    expect(addFlag(bar({ selection: ['f1', 'f2'] }))).toMatch(/disabled/);
    expect(addFlag(bar({ selection: ['f3'] }))).not.toMatch(/disabled/);
  });

  it('offers Remove for a flag that exists, and not for a new one', () => {
    const existing = bar({ editing: { id: 2, target: 'e4', text: 'deburr' } });
    expect(existing).toContain('Flag #2 on e4');
    expect(existing).toContain('Remove');
    const fresh = bar({ editing: { target: 'f3', text: '' } });
    expect(fresh).toContain('New flag on f3');
    expect(fresh).not.toContain('Remove');
  });

  it("limits the field to the engine's longest flag text", () => {
    expect(FLAG_TEXT_LIMIT).toBe(MAX_FLAG_TEXT);
  });

  it('saves a new flag on its target, a changed one by id, and nothing for empty text', () => {
    expect(flagSave({ target: 'f3', text: '  tap M6 ' })).toEqual({ target: 'f3', text: 'tap M6' });
    expect(flagSave({ id: 2, target: 'f3', text: 'tap M8' })).toEqual({ id: 2, text: 'tap M8' });
    expect(flagSave({ target: 'f3', text: '   ' })).toBeUndefined();
  });
});
