import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { MAX_FLAG_TEXT } from '../src/model3d/scene';
import { drawFlags, leaderCasing } from '../web/src/viewer/flagdraw';
import {
  type FlagBox,
  type FlagPin,
  flagAt,
  flagBoxesToAvoid,
  flagPins,
  layoutFlags,
  leaderCrossings,
  leaderOf,
  outlineOf,
  wrapFlagText,
} from '../web/src/viewer/flaglayout';
import { KEEP_TEXT_UP_TO } from '../web/src/viewer/flagrows';
import { segmentHitsRect } from '../web/src/viewer/geometry';
import { placeTags } from '../web/src/viewer/labels';
import { cancelOnEscape, FLAG_TEXT_LIMIT, FlagBar, flagSave } from '../web/src/views/FlagBar';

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
    expect(one.leader).toEqual({ x: one.pin.x, y: one.box.y + one.box.height });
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
    leader: { x: 180, y: 236 },
  };
  it('names the flag whose box is under a point', () => {
    expect(flagAt([box], 120, 210)).toBe(7);
    expect(flagAt([box], 90, 210)).toBeUndefined();
  });

  it('ends a leader beside the part on the inner edge, level with the pin when the box spans it', () => {
    const [beside] = layoutFlags([pin(1, 600, 300)], FRAME, OUTLINE, measure);
    expect(beside.leader).toEqual({ x: beside.box.x, y: 300 });
  });

  it("finds every leader that runs through another flag's box, and not one that only touches its own", () => {
    const other: FlagBox = {
      ...box,
      id: 8,
      pin: { x: 0, y: 0 },
      leader: { x: 0, y: 0 },
      box: { x: 300, y: 280, width: 50, height: 40 },
    };
    expect(leaderCrossings([box, other])).toEqual([{ leader: 7, box: 8 }]);
    expect(leaderCrossings([box, { ...other, box: { x: 300, y: 400, width: 50, height: 40 } }])).toEqual([]);
    expect(segmentHitsRect(leaderOf(box), box.box)).toBe(false);
  });

  it('counts a leader that grazes another box, within two units of its edge, as crossing it', () => {
    // The leader runs level at y 300 from x 180 to 400; a box whose bottom is 1 unit above it.
    const flat: FlagBox = { ...box, pin: { x: 400, y: 300 }, leader: { x: 180, y: 300 } };
    const above = (bottom: number): FlagBox => ({
      ...box,
      id: 8,
      pin: { x: 0, y: 0 },
      leader: { x: 0, y: 0 },
      box: { x: 250, y: bottom - 40, width: 50, height: 40 },
    });
    expect(leaderCrossings([flat, above(299)])).toEqual([{ leader: 7, box: 8 }]);
    expect(leaderCrossings([flat, above(297)])).toEqual([]);
  });
});

/** Pins from a fixed pseudo-random sequence inside `area`, so a test sees the same scatter every run. */
function scattered(count: number, area: Rect, text = (id: number) => `note ${id} on this piece`): FlagPin[] {
  let seed = 7;
  const next = () => {
    seed = (seed * 48271) % 2147483647;
    return seed / 2147483647;
  };
  return Array.from({ length: count }, (_, i) =>
    pin(i + 1, area.x + next() * area.width, area.y + next() * area.height, text(i + 1)),
  );
}

/** A grid of pins spread over `area`, `columns` across. */
function spreadOver(count: number, columns: number, area: Rect): FlagPin[] {
  const rows = Math.ceil(count / columns);
  return Array.from({ length: count }, (_, i) =>
    pin(
      i + 1,
      area.x + ((i % columns) + 0.5) * (area.width / columns),
      area.y + (Math.floor(i / columns) + 0.5) * (area.height / rows),
      `note ${i + 1}: check this`,
    ),
  );
}

/** A part as wide as a snapshot can show without leaving a box's width beside it: boxes go above and below. */
const WIDE = { x: 120, y: 220, width: 784, height: 330 };

describe('leaders and boxes', () => {
  it("the pane's three flags (narrow pane, part filling its width): no leader runs through another box", () => {
    const frame = { width: 400, height: 530 };
    const outline = { x: 77, y: 195, width: 265, height: 180 };
    const pins = [
      pin(1, 263, 286, 'Top face: lap to Ra 0.8 after machining'),
      pin(2, 201, 250, 'Hole wall: ream to 10H7'),
      pin(3, 154, 280, 'Break this edge 0.5 x 45 deg'),
    ];
    const boxes = layoutFlags(pins, frame, outline, measure);
    expect(leaderCrossings(boxes)).toEqual([]);
    expectNoOverlap(boxes);
    expectInside(boxes, frame);
    for (const b of boxes) expect(overlaps(b.box, outline), `#${b.id}`).toBe(false);
  });

  for (const count of [6, 12])
    for (const [mode, outline] of [
      ['columns', OUTLINE],
      ['rows', WIDE],
    ] as const)
      it(`${count} well-spread pins in ${mode}: no leader runs through another box`, () => {
        const pins = spreadOver(count, count === 6 ? 3 : 4, {
          x: outline.x + 20,
          y: outline.y + 20,
          width: outline.width - 40,
          height: outline.height - 40,
        });
        const boxes = layoutFlags(pins, FRAME, outline, measure);
        const beside = boxes.every((b) => b.box.x + b.box.width <= outline.x || b.box.x >= outline.x + outline.width);
        expect(beside).toBe(mode === 'columns');
        expect(leaderCrossings(boxes)).toEqual([]);
        for (const b of boxes) expect(b.lines.length, `#${b.id} keeps its text`).toBeGreaterThan(1);
        expectNoOverlap(boxes);
      });

  for (const [mode, outline, ceiling] of [
    ['columns', OUTLINE, 0],
    ['rows', WIDE, 20],
  ] as const)
    it(`40 scattered pins in ${mode}: at most ${ceiling} leaders run through another box`, () => {
      const boxes = layoutFlags(scattered(40, outline), FRAME, outline, measure);
      expect(boxes).toHaveLength(40);
      expectNoOverlap(boxes);
      expect(leaderCrossings(boxes).length).toBeLessThanOrEqual(ceiling);
    });

  it('every leader meets its own box on an edge that faces its pin', () => {
    for (const outline of [OUTLINE, WIDE])
      for (const b of layoutFlags(scattered(20, outline), FRAME, outline, measure)) {
        const { x, y, width, height } = b.box;
        const end = b.leader;
        const onEdge =
          ((end.x === x || end.x === x + width) && end.y >= y && end.y <= y + height) ||
          ((end.y === y || end.y === y + height) && end.x >= x && end.x <= x + width);
        expect(onEdge, `#${b.id}`).toBe(true);
        const faces =
          (end.x === x && b.pin.x <= x) ||
          (end.x === x + width && b.pin.x >= x + width) ||
          (end.y === y && b.pin.y <= y) ||
          (end.y === y + height && b.pin.y >= y + height);
        expect(faces, `#${b.id}`).toBe(true);
      }
  });

  it('rows: the same for the same input', () => {
    const pins = scattered(15, WIDE);
    expect(layoutFlags(pins, FRAME, WIDE, measure)).toEqual(layoutFlags(pins, FRAME, WIDE, measure));
  });

  it("rows: a band of several rows keeps the farther rows' leaders out of the nearer rows' boxes", () => {
    // Five long notes on a part with room only below it: four boxes fit in a row, so two rows in one band, and the
    // near row leaves a gap for the far box's leader.
    const outline = { x: 100, y: 20, width: 824, height: 420 };
    const pins = spreadOver(5, 3, { x: 160, y: 80, width: 704, height: 300 }).map((p) => ({
      ...p,
      text: `${p.text}, and its neighbour too`,
    }));
    const boxes = layoutFlags(pins, FRAME, outline, measure);
    expect(new Set(boxes.map((b) => b.box.y)).size).toBe(2);
    for (const b of boxes) expect(b.box.y).toBeGreaterThanOrEqual(outline.y + outline.height);
    for (const b of boxes) expect(b.lines.length, `#${b.id}`).toBeGreaterThan(1);
    expectNoOverlap(boxes);
    expect(leaderCrossings(boxes)).toEqual([]);
  });

  it('rows: the lowest ids keep their text, and only crossed boxes give it up', () => {
    const boxes = layoutFlags(scattered(40, WIDE), FRAME, WIDE, measure);
    for (const b of boxes.filter((f) => f.id <= KEEP_TEXT_UP_TO)) expect(b.lines.length, `#${b.id}`).toBeGreaterThan(1);
    expect(boxes.filter((b) => b.lines.length > 1).length).toBeGreaterThanOrEqual(13);
  });

  it('rows: 12 scattered pins at 1024×768 all keep their text, and no leader crosses a box', () => {
    const boxes = layoutFlags(scattered(12, WIDE), FRAME, WIDE, measure);
    expect(boxes.filter((b) => b.lines.length > 1)).toHaveLength(12);
    expect(leaderCrossings(boxes)).toEqual([]);
  });

  describe('in the narrow pane (400×530, the part filling its width)', () => {
    const frame = { width: 400, height: 530 };
    const outline = { x: 77, y: 195, width: 265, height: 180 };
    const kept = (n: number) => {
      const boxes = layoutFlags(scattered(n, outline), frame, outline, measure);
      expectNoOverlap(boxes);
      expectInside(boxes, frame);
      return { text: boxes.filter((b) => b.lines.length > 1).length, crossings: leaderCrossings(boxes).length };
    };
    // A crossing left here passes under the box: with 8 flags or fewer none gives up its text for one.
    it('6 flags all keep their text (2 leaders pass under a box)', () => {
      expect(kept(6)).toEqual({ text: 6, crossings: 2 });
    });
    it('8 flags all keep their text (4 leaders pass under a box)', () => {
      expect(kept(8)).toEqual({ text: 8, crossings: 4 });
    });
    it('10 flags: at least 7 keep their text', () => {
      expect(kept(10).text).toBeGreaterThanOrEqual(7);
    });
  });

  it('measures each box once with its text and once without', () => {
    let calls = 0;
    const counting = (text: string) => {
      calls += 1;
      return measure(text);
    };
    const pins = scattered(40, WIDE, (id) => `flag ${id} with a note long enough to wrap onto a second line`);
    layoutFlags(pins, FRAME, WIDE, counting);
    const lines = pins.reduce((n, p) => n + 1 + wrapFlagText(p.text).length, 0);
    expect(calls).toBe(lines + pins.length);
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
      boxes.map((b) => leaderOf(b, scale)),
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
    // Nor does any leader run through a tag.
    for (const t of tags)
      for (const b of boxes)
        expect(
          segmentHitsRect(leaderOf(b, scale), { x: t.x - t.w / 2, y: t.y - t.h / 2, width: t.w, height: t.h }),
        ).toBe(false);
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

  it('closes the editor on Escape, and leaves other keys to the field', () => {
    let cancelled = 0;
    let prevented = 0;
    const onKey = cancelOnEscape(() => cancelled++);
    const press = (key: string, keyCode = 0) =>
      onKey({ key, nativeEvent: { isComposing: false, keyCode } as KeyboardEvent, preventDefault: () => prevented++ });
    press('a');
    // An input method's own Escape, which only drops what is being composed.
    press('Escape', 229);
    expect([cancelled, prevented]).toEqual([0, 0]);
    press('Escape');
    expect([cancelled, prevented]).toEqual([1, 1]);
  });
});

describe('leaders on a dark pane', () => {
  it('get a light casing on a dark background, in the forms a theme gives, and none on a light one', () => {
    for (const dark of ['#1b1b1b', '#000', 'rgb(27, 27, 27)', 'rgba(20, 22, 28, 1)', 'rgb(27 27 27)'])
      expect(leaderCasing(dark), dark).toBe('rgba(255, 255, 255, 0.6)');
    for (const light of ['#ffffff', '#f4f5f7', 'rgb(244, 245, 247)', '#FFF'])
      expect(leaderCasing(light), light).toBeUndefined();
  });

  it('get no casing from a colour it cannot read', () => {
    for (const odd of ['', 'transparent', 'hsl(0 0% 10%)', 'rgb(300, 0, 0)', '#12345'])
      expect(leaderCasing(odd)).toBeUndefined();
  });

  /** A canvas context that records each stroke's colour, width and dashes. */
  function recorder() {
    const strokes: { style: string; width: number; dashed: boolean }[] = [];
    let dash: number[] = [];
    const ctx = {
      strokeStyle: '',
      fillStyle: '',
      lineWidth: 1,
      globalAlpha: 1,
      font: '',
      textAlign: '',
      textBaseline: '',
      save() {},
      restore() {},
      beginPath() {},
      moveTo() {},
      lineTo() {},
      roundRect() {},
      arc() {},
      fill() {},
      fillText() {},
      setLineDash(d: number[]) {
        dash = d;
      },
      stroke() {
        strokes.push({ style: ctx.strokeStyle, width: ctx.lineWidth, dashed: dash.length > 0 });
      },
    };
    return { ctx: ctx as unknown as CanvasRenderingContext2D, strokes };
  }

  const seen: FlagBox = {
    id: 1,
    pin: { x: 10, y: 10 },
    box: { x: 50, y: 50, width: 40, height: 25 },
    hidden: false,
    lines: ['#1'],
    leader: { x: 50, y: 60 },
  };
  const hidden: FlagBox = { ...seen, id: 2, hidden: true };

  it('stroke each leader, dashed ones too, first wide in the casing and then in ink on top', () => {
    const { ctx, strokes } = recorder();
    drawFlags(ctx, [seen, hidden], 2, 'rgba(255, 255, 255, 0.6)');
    const leaders = strokes.slice(0, 4);
    expect(leaders.map((s) => [s.style, s.width, s.dashed])).toEqual([
      ['rgba(255, 255, 255, 0.6)', 7, false],
      ['rgba(20, 22, 28, 0.9)', 3, false],
      ['rgba(255, 255, 255, 0.6)', 7, true],
      ['rgba(20, 22, 28, 0.9)', 3, true],
    ]);
  });

  it('leave a snapshot as it was without a casing: one ink stroke a leader', () => {
    const { ctx, strokes } = recorder();
    drawFlags(ctx, [seen, hidden], 1);
    expect(strokes.slice(0, 2).map((s) => [s.style, s.width])).toEqual([
      ['rgba(20, 22, 28, 0.9)', 1.5],
      ['rgba(20, 22, 28, 0.9)', 1.5],
    ]);
    expect(strokes.every((s) => !s.style.startsWith('rgba(255'))).toBe(true);
  });
});
