import { describe, expect, it } from 'vitest';
import { addOp, type Doc, EMPTY_DOC, JPEG_BLOCK, type Op, REDACT_COLOR, type Rect, undo } from '../web/src/annotate';
import { type Encoding, EXPORT_ATTEMPTS, imageRoom, TOO_LARGE_AFTER_EDIT } from '../web/src/attachment';
import {
  APPLY_CROP_FIRST,
  type Box,
  closeAction,
  DRAG_SLOP,
  drawShown,
  exportEdit,
  finishDone,
  finishGesture,
  type Held,
  keepDrag,
  LEAST_BOX,
  type Pending,
  pendingOf,
  SAVE_FAILED,
  shownOps,
  WIDER_BLACK_OUTS,
} from '../web/src/imageedit';

type Call = [name: string, ...args: unknown[]];

/** A 2D context that writes down each call and each property set, as in web-annotate.test.ts: vitest has no canvas. */
function recorder(): { ctx: never; calls: Call[] } {
  const calls: Call[] = [];
  const ctx = new Proxy(
    {},
    {
      get:
        (_, name: string) =>
        (...args: unknown[]) => {
          calls.push([name, ...args]);
        },
      set: (_, name: string, value) => {
        calls.push(['set', name, value]);
        return true;
      },
    },
  );
  return { ctx: ctx as never, calls };
}

const BASE = { width: 1280, height: 800, source: 'the working canvas' };
const PNG = { name: 'shot.png', mime: 'image/png', data: 'iVBORw0KGgo=' };
const PHOTO = { name: 'holiday.jpg', mime: 'image/jpeg', data: '/9j/4AAQ' };
const SECRET: Rect = { x: 233, y: 217, width: 239, height: 37 };
const redact = (rect: Rect = SECRET): Op => ({ kind: 'redact', rect });
const stroke: Op = {
  kind: 'stroke',
  color: '#ffd60a',
  width: 20,
  points: [
    { x: 10, y: 10 },
    { x: 90, y: 40 },
  ],
};

/**
 * A stand-in for the canvas the export draws on: it records the drawing, and "encodes" to as many bytes as `bytes`
 * says for each encoding, noting how much had been drawn when each encoding was asked for.
 */
function studio(bytes: (encoding: Encoding) => number = () => 1000) {
  const surfaces: { size: { width: number; height: number }; calls: Call[] }[] = [];
  const encoded: { encoding: Encoding; drawn: Call[] }[] = [];
  const easel = (size: { width: number; height: number }) => {
    const { ctx, calls } = recorder();
    surfaces.push({ size, calls });
    return {
      ctx,
      encode: async (encoding: Encoding) => {
        // What the encoder sees is the drawing since the canvas was last cleared.
        const from = calls.findLastIndex((c) => c[0] === 'save');
        encoded.push({ encoding, drawn: calls.slice(from) });
        return new Uint8Array(bytes(encoding)).fill(7);
      },
    };
  };
  return { easel, surfaces, encoded };
}

/** What the screen draws for the same marks: drawShown, as ImageViewer's canvas calls it. */
function screen(ops: Op[], pending: Pending, mime: string): Call[] {
  const { ctx, calls } = recorder();
  drawShown(ctx, ops, pending, BASE, { mime });
  return calls;
}

const fills = (calls: Call[]) => {
  const out: { rect: number[]; style: unknown; alpha: unknown }[] = [];
  calls.forEach((c, i) => {
    if (c[0] !== 'fillRect') return;
    const before = calls.slice(0, i);
    out.push({
      rect: c.slice(1) as number[],
      style: before.findLast((b) => b[0] === 'set' && b[1] === 'fillStyle')?.[2],
      alpha: before.findLast((b) => b[0] === 'set' && b[1] === 'globalAlpha')?.[2],
    });
  });
  return out;
};
const black = (calls: Call[]) => fills(calls).filter((f) => f.style === REDACT_COLOR);
const covers = (outer: number[], inner: Rect) =>
  outer[0] <= inner.x &&
  outer[1] <= inner.y &&
  outer[0] + outer[2] >= inner.x + inner.width &&
  outer[1] + outer[3] >= inner.y + inner.height;

describe('what shows on the canvas', () => {
  it('is the marks, with a rectangle still being placed to black out drawn as one of them', () => {
    const box: Box = { kind: 'redact', rect: SECRET };
    expect(shownOps([stroke], { box })).toEqual([stroke, redact()]);
    expect(shownOps([stroke], {})).toEqual([stroke]);
  });

  it('does not draw a crop that is waiting for Apply: its frame is drawn over the image, not into it', () => {
    expect(shownOps([stroke], { box: { kind: 'crop', rect: SECRET } })).toEqual([stroke]);
  });

  it('adds what a drag is in the middle of, and hides a label while it is being typed again', () => {
    const label: Op = {
      kind: 'text',
      x: 5,
      y: 5,
      text: 'a',
      color: '#111111',
      size: 20,
      width: 9,
      height: 24,
      baseline: 19,
    };
    expect(shownOps([label], { stroke: stroke as Extract<Op, { kind: 'stroke' }> })).toEqual([label, stroke]);
    expect(shownOps([label], { redact: SECRET })).toEqual([label, redact()]);
    expect(shownOps([label], { move: { index: 0, to: { x: 50, y: 60 } } })).toEqual([{ ...label, x: 50, y: 60 }]);
    expect(shownOps([label, stroke], { hide: 0 })).toEqual([stroke]);
  });

  it("draws a photo's black-outs on the JPEG's 16-pixel blocks, as Done will save them", () => {
    // A photo is saved as a JPEG, whose blocks a black-out grows to: the screen shows all that will be black.
    for (const mime of ['image/jpeg', 'image/webp', 'image/heic']) {
      const { ctx, calls } = recorder();
      drawShown(ctx, [redact()], {}, BASE, { mime, font: 'Inter' });
      expect(black(calls), mime).toEqual([{ rect: [224, 208, 256, 48], style: REDACT_COLOR, alpha: 1 }]);
    }
    // The same blocks for an area still being dragged.
    const { ctx, calls } = recorder();
    drawShown(ctx, [], { redact: SECRET }, BASE, { mime: 'image/jpeg' });
    expect(black(calls)[0].rect).toEqual([224, 208, 256, 48]);
  });

  it("draws a screenshot's black-outs exactly where they were dragged, as a PNG saves them", () => {
    const { ctx, calls } = recorder();
    drawShown(ctx, [redact()], {}, BASE, { mime: 'image/png' });
    expect(black(calls)).toEqual([{ rect: [233, 217, 239, 37], style: REDACT_COLOR, alpha: 1 }]);
  });

  it('draws text in the font it is given, over the working image', () => {
    const label: Op = {
      kind: 'text',
      x: 5,
      y: 5,
      text: 'a',
      color: '#111111',
      size: 20,
      width: 9,
      height: 24,
      baseline: 19,
    };
    const { ctx, calls } = recorder();
    drawShown(ctx, [label], {}, BASE, { mime: 'image/png', font: 'Inter' });
    expect(calls.find((c) => c[0] === 'drawImage')?.[1]).toBe(BASE);
    expect(calls.filter((c) => c[0] === 'set' && c[1] === 'font').map((c) => c[2])).toEqual([
      expect.stringContaining('Inter'),
    ]);
  });
});

describe('Done: the image that replaces the attachment', () => {
  it('keeps the attachment as it is when there are no marks: the same bytes and the same name', async () => {
    const s = studio();
    expect(await exportEdit({ picture: PNG, ops: [], base: BASE, room: imageRoom([]), easel: s.easel })).toEqual({
      kind: 'unchanged',
    });
    expect(s.surfaces).toEqual([]);
    expect(s.encoded).toEqual([]);
  });

  it('saves the marked-up image under the name with a suffix', async () => {
    const s = studio(() => 6);
    const out = await exportEdit({ picture: PNG, ops: [stroke], base: BASE, room: imageRoom([]), easel: s.easel });
    expect(out).toEqual({
      kind: 'saved',
      picture: { name: 'shot-edited.png', mime: 'image/png', data: 'BwcHBwcH' },
    });
    expect(s.surfaces[0].size).toEqual({ width: 1280, height: 800 });
  });

  it('sends what is drawn: a rectangle placed from the keyboard and not yet confirmed is blacked out too', async () => {
    // Black out, Enter on the image, arrows over the secret, then Done instead of Enter. The screen shows black.
    const box: Box = { kind: 'redact', rect: SECRET };
    const s = studio();
    const out = await exportEdit({
      picture: PNG,
      ops: [],
      pending: { box },
      base: BASE,
      room: imageRoom([]),
      easel: s.easel,
    });
    expect(out.kind).toBe('saved');
    const drawn = s.encoded[0].drawn;
    expect(black(drawn)).toEqual([{ rect: [233, 217, 239, 37], style: REDACT_COLOR, alpha: 1 }]);
    // The same calls, in the same order, as the canvas on screen was given.
    expect(drawn).toEqual(screen([], { box }, PNG.mime));
  });

  it('draws the export exactly as the screen for marks and a pending rectangle together', async () => {
    const box: Box = { kind: 'redact', rect: SECRET };
    const ops = [stroke, redact({ x: 600.4, y: 20.2, width: 31.3, height: 12.9 })];
    for (const picture of [PNG, PHOTO]) {
      const s = studio();
      await exportEdit({ picture, ops, pending: { box }, base: BASE, room: imageRoom([]), easel: s.easel });
      const drawn = s.encoded[0].drawn.filter((c) => !(c[0] === 'set' && c[1] === 'fillStyle' && c[2] === '#ffffff'));
      const shown = screen(ops, { box }, picture.mime);
      expect(black(drawn), picture.name).toEqual(black(shown));
      expect(drawn.filter((c) => c[0] === 'stroke' || c[0] === 'drawImage')).toEqual(
        shown.filter((c) => c[0] === 'stroke' || c[0] === 'drawImage'),
      );
    }
  });

  it('sends what a drag is in the middle of when Done is chosen: an area being dragged is blacked out', async () => {
    // Done from the keyboard (or a second finger) while the mouse still holds an area to black out: the screen
    // paints it black, so the image sent has it black too.
    const s = studio();
    const out = await exportEdit({
      picture: PNG,
      ops: [stroke],
      pending: { redact: SECRET },
      base: BASE,
      room: imageRoom([]),
      easel: s.easel,
    });
    expect(out.kind).toBe('saved');
    expect(black(s.encoded[0].drawn)).toEqual([{ rect: [233, 217, 239, 37], style: REDACT_COLOR, alpha: 1 }]);
    expect(s.encoded[0].drawn).toEqual(screen([stroke], { redact: SECRET }, PNG.mime));
  });

  it('sends a highlight still being drawn and a label still being moved, where the screen shows them', async () => {
    const label: Op = {
      kind: 'text',
      x: 5,
      y: 5,
      text: 'Gate B12',
      color: '#111111',
      size: 20,
      width: 90,
      height: 24,
      baseline: 19,
    };
    const drawing = { ...stroke, points: [{ x: 300, y: 300 }] } as Extract<Op, { kind: 'stroke' }>;
    const pending = { stroke: drawing, move: { index: 0, to: { x: 400, y: 500 } } };
    const s = studio();
    const out = await exportEdit({
      picture: PNG,
      ops: [label],
      pending,
      base: BASE,
      room: imageRoom([]),
      easel: s.easel,
    });
    expect(out.kind).toBe('saved');
    const drawn = s.encoded[0].drawn;
    expect(drawn.find((c) => c[0] === 'fillText')).toEqual(['fillText', 'Gate B12', 400, 519]);
    expect(drawn.filter((c) => c[0] === 'moveTo')).toContainEqual(['moveTo', 300, 300]);
    expect(drawn).toEqual(screen([label], pending, PNG.mime));
  });

  it('refuses while a crop waits for Apply, since the screen still shows what the crop would cut', async () => {
    const box: Box = { kind: 'crop', rect: { x: 0, y: 0, width: 640, height: 400 } };
    for (const ops of [[], [stroke]]) {
      const s = studio();
      expect(
        await exportEdit({ picture: PNG, ops, pending: { box }, base: BASE, room: imageRoom([]), easel: s.easel }),
      ).toEqual({
        kind: 'refused',
        message: APPLY_CROP_FIRST,
      });
      expect(s.encoded).toEqual([]);
    }
    expect(APPLY_CROP_FIRST).toBe('Apply or cancel the crop first.');
  });

  it('saves the cropped size, with the origin moved so nothing outside the crop is on the canvas', async () => {
    const ops: Op[] = [{ kind: 'crop', rect: { x: 20, y: 60, width: 980, height: 500 } }, redact()];
    const s = studio();
    await exportEdit({ picture: PNG, ops, base: BASE, room: imageRoom([]), easel: s.easel });
    expect(s.surfaces[0].size).toEqual({ width: 980, height: 500 });
    expect(s.encoded[0].drawn.find((c) => c[0] === 'setTransform')).toEqual(['setTransform', 1, 0, 0, 1, -20, -60]);
  });

  it('refuses an image that fits no way, and says how to make it fit', async () => {
    const s = studio(() => 9e6);
    expect(
      await exportEdit({ picture: PHOTO, ops: [redact()], base: BASE, room: imageRoom([]), easel: s.easel }),
    ).toEqual({ kind: 'refused', message: TOO_LARGE_AFTER_EDIT });
    // Every quality was tried, and then a smaller size, before giving up.
    const jpegs = EXPORT_ATTEMPTS.filter((a) => a.mime === 'image/jpeg');
    expect(s.encoded.map((e) => e.encoding)).toEqual([...jpegs, { ...jpegs[2], scale: expect.any(Number) }]);
  });

  it('saves a photo that fits at no quality smaller, from the same drawing, black-outs included', async () => {
    // A 12-megapixel photo: attached unedited it is made smaller to fit, so one mark must not get it refused.
    const s = studio((e) => (e.quality ?? 1) * 3_000_000 * (e.scale ?? 1) ** 2);
    const out = await exportEdit({
      picture: PHOTO,
      ops: [redact()],
      base: BASE,
      room: imageRoom([]),
      easel: s.easel,
    });
    expect(out).toMatchObject({ kind: 'saved', picture: { mime: 'image/jpeg' } });
    const last = s.encoded[s.encoded.length - 1];
    expect(last.encoding.scale).toBeGreaterThan(0.5);
    expect(last.drawn).toEqual(s.encoded[0].drawn);
    expect(black(last.drawn)).toHaveLength(1);
  });

  it('refuses when the other attachments have left no room', async () => {
    const s = studio(() => 300_000);
    const room = imageRoom(['x'.repeat(900_000)]);
    const out = await exportEdit({ picture: PNG, ops: [redact()], base: BASE, room, easel: s.easel });
    expect(out).toEqual({ kind: 'refused', message: TOO_LARGE_AFTER_EDIT });
  });

  it('saves a photo that is not a JPEG as a JPEG: a WebP with one area blacked out is not refused', async () => {
    const webp = { name: 'holiday.webp', mime: 'image/webp', data: 'UklGRuoq' };
    const s = studio((e) => (e.mime === 'image/png' ? 4_000_000 : 180_000));
    const out = await exportEdit({ picture: webp, ops: [redact()], base: BASE, room: imageRoom([]), easel: s.easel });
    expect(out).toMatchObject({ kind: 'saved', picture: { name: 'holiday-edited.jpg', mime: 'image/jpeg' } });
    expect(s.encoded.map((e) => e.encoding.mime)).toEqual(['image/jpeg']);
  });

  it('turns a screenshot into a JPEG before refusing it, drawn again for that encoding', async () => {
    const s = studio((e) => (e.mime === 'image/png' ? 2_000_000 : 200_000));
    const out = await exportEdit({
      picture: PNG,
      ops: [stroke, redact()],
      block: JPEG_BLOCK,
      base: BASE,
      room: imageRoom([]),
      easel: s.easel,
    });
    expect(out).toMatchObject({ kind: 'saved', picture: { name: 'shot-edited.jpg', mime: 'image/jpeg' } });
    expect(s.encoded.map((e) => e.encoding.mime)).toEqual(['image/png', 'image/jpeg']);
    // One canvas, drawn twice: a JPEG has no see-through pixels, so paper goes under the image for it alone.
    expect(s.surfaces).toHaveLength(1);
    expect(fills(s.encoded[1].drawn)[0]).toEqual({ rect: [0, 0, 1280, 800], style: '#ffffff', alpha: 1 });
    expect(fills(s.encoded[0].drawn).some((f) => f.style === '#ffffff')).toBe(false);
    // The black-outs on the blocks the screen shows them on, for both.
    expect(black(s.encoded[0].drawn)[0].rect).toEqual([224, 208, 256, 48]);
    expect(black(s.encoded[1].drawn)[0].rect).toEqual([224, 208, 256, 48]);
  });

  it('shows the wider black-outs a JPEG needs before saving a screenshot too large for a PNG as one', async () => {
    // The screen showed the black-out exactly where it was dragged; a JPEG grows it to the 16-pixel block lines.
    // That is not saved unseen: Done says so, the screen draws the JPEG's blocks, and the next Done saves them.
    const bytes = (e: Encoding) => (e.mime === 'image/png' ? 2_000_000 : 200_000);
    const first = studio(bytes);
    const out = await exportEdit({
      picture: PNG,
      ops: [redact()],
      base: BASE,
      room: imageRoom([]),
      easel: first.easel,
    });
    expect(out).toEqual({ kind: 'widened', block: JPEG_BLOCK, message: WIDER_BLACK_OUTS });
    const { ctx, calls } = recorder();
    drawShown(ctx, [redact()], {}, BASE, { mime: PNG.mime, block: JPEG_BLOCK });
    expect(black(calls)[0].rect).toEqual([224, 208, 256, 48]);
    const again = studio(bytes);
    const saved = await exportEdit({
      picture: PNG,
      ops: [redact()],
      block: JPEG_BLOCK,
      base: BASE,
      room: imageRoom([]),
      easel: again.easel,
    });
    expect(saved).toMatchObject({ kind: 'saved', picture: { mime: 'image/jpeg' } });
    expect(black(again.encoded.at(-1)?.drawn ?? [])).toEqual(black(calls));
    // Says that nothing was attached, why, what changed on the screen, and what to do next.
    expect(WIDER_BLACK_OUTS).toBe(
      'Not attached yet. As a PNG this image is too large, so it will be a JPEG, and its black-outs now reach the ' +
        'next 16-pixel line, as shown. Check them, then choose Done again.',
    );
  });

  it('saves a screenshot too large for a PNG as a JPEG at once when it has nothing blacked out', async () => {
    const s = studio((e) => (e.mime === 'image/png' ? 2_000_000 : 200_000));
    const out = await exportEdit({ picture: PNG, ops: [stroke], base: BASE, room: imageRoom([]), easel: s.easel });
    expect(out).toMatchObject({ kind: 'saved', picture: { mime: 'image/jpeg' } });
  });

  it('keeps a blacked-out area black at every quality a JPEG is tried at', async () => {
    // Each step encodes the same drawing: the black area is the last thing drawn, opaque, and reaches past the area
    // the owner chose to the encoder's own block lines, so no block that holds a covered pixel holds anything else.
    const jpegs = EXPORT_ATTEMPTS.filter((a) => a.mime === 'image/jpeg');
    expect(jpegs.length).toBe(3);
    expect(jpegs.map((a) => a.quality)).toEqual([...jpegs.map((a) => a.quality)].sort((a, b) => (b ?? 0) - (a ?? 0)));
    expect(jpegs.at(-1)?.quality).toBeGreaterThanOrEqual(0.5);
    const crop: Op = { kind: 'crop', rect: { x: 20, y: 60, width: 980, height: 500 } };
    const s = studio((e) => (e.quality === jpegs.at(-1)?.quality ? 100_000 : 9e6));
    const out = await exportEdit({
      picture: PHOTO,
      ops: [crop, redact(), stroke],
      base: BASE,
      room: imageRoom([]),
      easel: s.easel,
    });
    expect(out).toMatchObject({ kind: 'saved', picture: { mime: 'image/jpeg' } });
    expect(s.encoded.map((e) => e.encoding)).toEqual(jpegs);
    for (const { encoding, drawn } of s.encoded) {
      const areas = black(drawn);
      expect(areas, String(encoding.quality)).toHaveLength(1);
      const [x, y, width, height] = areas[0].rect;
      expect(areas[0].alpha).toBe(1);
      expect(covers([x + 1, y + 1, width - 2, height - 2], SECRET)).toBe(true);
      // On block lines counted from the saved image's own corner, which is the crop's.
      for (const edge of [x - 20, y - 60, x + width - 20, y + height - 60]) expect(edge % JPEG_BLOCK).toBe(0);
      expect(drawn.findLastIndex((c) => c[0] === 'fillRect')).toBeGreaterThan(
        drawn.findLastIndex((c) => c[0] === 'stroke'),
      );
    }
  });
});

describe('Done chosen in the middle of a drag', () => {
  // Done from the keyboard, or a second finger, while the mouse still holds an area to black out over a secret.
  const held = (): Held => ({ current: { kind: 'redact', from: { x: SECRET.x, y: SECRET.y }, rect: SECRET } });
  const doc = addOp(EMPTY_DOC, stroke);
  /** A screenshot too large to send as a PNG: it fits only as a JPEG, whose black-outs reach the 16-pixel lines. */
  const ladder = (e: Encoding) => (e.mime === 'image/png' ? 2_000_000 : 200_000);
  const done = (
    over: Partial<Parameters<typeof finishDone>[0]> & { easel: Parameters<typeof finishDone>[0]['easel'] },
  ) => {
    const shown: Doc[] = [];
    const run = finishDone({
      doc,
      held: held(),
      box: undefined,
      block: 1,
      picture: PNG,
      base: BASE,
      room: imageRoom([]),
      show: (d) => shown.push(d),
      ...over,
    });
    return { run, shown };
  };

  it('shows what a drag is in the middle of, beside the rectangle being placed and a label typed again', () => {
    const box: Box = { kind: 'redact', rect: SECRET };
    expect(pendingOf(undefined, box)).toEqual({ box });
    expect(pendingOf(held().current, undefined)).toEqual({ box: undefined, redact: SECRET });
    const op = stroke as Extract<Op, { kind: 'stroke' }>;
    expect(pendingOf({ kind: 'stroke', op }, undefined, 2)).toEqual({ box: undefined, stroke: op, hide: 2 });
    const move = { kind: 'moveText' as const, index: 0, grip: { x: 0, y: 0 }, to: { x: 9, y: 9 }, moved: false };
    expect(pendingOf(move, undefined)).toEqual({ box: undefined });
    expect(pendingOf({ ...move, moved: true }, undefined)).toEqual({ box: undefined, move: { index: 0, to: move.to } });
  });

  it('keeps the black-out being dragged as a mark of its own, one step undo takes back, and ends the drag', () => {
    const box: Box = { kind: 'redact', rect: { x: 1, y: 2, width: 30, height: 40 } };
    const h = held();
    const kept = keepDrag(doc, h, box);
    expect(kept.doc.ops).toEqual([stroke, redact()]);
    expect(kept.doc.past.length).toBe(doc.past.length + 1);
    const back = undo(kept.doc);
    expect(back.action).toBe('redact');
    expect(back.doc.ops).toEqual(doc.ops);
    // The pointer's release must not add it a second time.
    expect(h.current).toBeUndefined();
    // Only the rectangle still being placed is left for Done to draw beside the marks.
    expect(kept.pending).toEqual({ box });
    // What shows is unchanged: the same marks, now the document's.
    expect(shownOps(kept.doc.ops, kept.pending)).toEqual(shownOps(doc.ops, pendingOf(held().current, box)));
  });

  it('keeps a highlight being drawn and a label being moved too, and leaves the marks alone for a move or a press', () => {
    const op = { ...stroke, points: [{ x: 300, y: 300 }] } as Extract<Op, { kind: 'stroke' }>;
    expect(keepDrag(EMPTY_DOC, { current: { kind: 'stroke', op } }, undefined).doc.ops).toEqual([op]);
    const label: Op = {
      kind: 'text',
      x: 5,
      y: 5,
      text: 'a',
      color: '#111',
      size: 20,
      width: 9,
      height: 24,
      baseline: 19,
    };
    const labelled = addOp(EMPTY_DOC, label);
    const g = { kind: 'moveText' as const, index: 0, grip: { x: 0, y: 0 }, to: { x: 80, y: 90 }, moved: true };
    expect(keepDrag(labelled, { current: g }, undefined).doc.ops).toEqual([{ ...label, x: 80, y: 90 }]);
    expect(keepDrag(labelled, { current: { ...g, moved: false } }, undefined).doc).toBe(labelled);
    const h: Held = { current: { kind: 'pan', last: { x: 0, y: 0 } } };
    expect(keepDrag(doc, h, undefined).doc).toBe(doc);
    expect(h.current).toBeUndefined();
  });

  it('adds nothing for a press with Black out that never moved: nothing shows, and Done keeps the attachment', async () => {
    // Black out, the mouse pressed on the image and held still, Done from the keyboard. Nothing was drawn.
    const press = (): Held => ({ current: { kind: 'redact', from: { x: SECRET.x, y: SECRET.y } } });
    expect(black(screen([], pendingOf(press().current, undefined), PHOTO.mime))).toEqual([]);
    const h = press();
    expect(keepDrag(EMPTY_DOC, h, undefined)).toEqual({ doc: EMPTY_DOC, pending: { box: undefined } });
    expect(h.current).toBeUndefined();
    for (const picture of [PHOTO, PNG]) {
      const s = studio();
      const one = done({ doc: EMPTY_DOC, held: press(), picture, easel: s.easel });
      // No 32×16 square on a photo, and no screenshot saved again as `-edited` for nothing: the same bytes stay.
      expect(await one.run, picture.name).toEqual({ kind: 'close' });
      expect(one.shown).toEqual([EMPTY_DOC]);
      expect(s.surfaces).toEqual([]);
      expect(s.encoded).toEqual([]);
    }
    const s = studio();
    expect(
      await exportEdit({
        picture: PHOTO,
        ops: [],
        pending: pendingOf(press().current, undefined),
        base: BASE,
        room: imageRoom([]),
        easel: s.easel,
      }),
    ).toEqual({ kind: 'unchanged' });
    // Released instead, it is too small, as before.
    expect(finishGesture({ kind: 'redact', from: { x: 0, y: 0 } }, { doc, scale: 1 })).toEqual({ type: 'tooSmall' });
  });

  it('keeps a black-out dragged less than 4 CSS pixels when Done ends it: the screen already shows it black', async () => {
    const tiny: Rect = { x: 100, y: 100, width: 2, height: 1 };
    const g = { kind: 'redact' as const, from: { x: 100, y: 100 }, rect: tiny };
    const shown = black(screen([], pendingOf(g, undefined), PHOTO.mime));
    expect(shown).toHaveLength(1);
    const s = studio();
    const one = done({ doc: EMPTY_DOC, held: { current: g }, picture: PHOTO, easel: s.easel });
    expect(await one.run).toMatchObject({ kind: 'save', picture: { mime: 'image/jpeg' } });
    expect(one.shown.at(-1)?.ops).toEqual([redact(tiny)]);
    expect(black(s.encoded[0].drawn)).toEqual(shown);
  });

  it('keeps the dragged black-out through "widened" and sends it black from the next Done', async () => {
    const first = studio(ladder);
    const one = done({ easel: first.easel });
    const next = await one.run;
    expect(next).toEqual({ kind: 'stay', block: JPEG_BLOCK, said: { tone: 'notice', text: WIDER_BLACK_OUTS } });
    // The screen keeps the mark, as one of the document's, and draws it on the JPEG's blocks.
    const kept = one.shown.at(-1);
    expect(kept?.ops).toEqual([stroke, redact()]);
    const { ctx, calls } = recorder();
    drawShown(ctx, kept?.ops ?? [], {}, BASE, { mime: PNG.mime, block: next.kind === 'stay' ? next.block : 1 });
    expect(black(calls).map((f) => f.rect)).toEqual([[224, 208, 256, 48]]);
    // The owner checks them and chooses Done again: the drag has ended, and the secret is black in what is sent.
    const again = studio(ladder);
    const saved = await finishDone({
      doc: kept ?? EMPTY_DOC,
      held: { current: undefined },
      box: undefined,
      block: next.kind === 'stay' ? next.block : 1,
      picture: PNG,
      base: BASE,
      room: imageRoom([]),
      easel: again.easel,
      show: () => {},
    });
    expect(saved).toMatchObject({ kind: 'save', picture: { mime: 'image/jpeg', name: 'shot-edited.jpg' } });
    expect(black(again.encoded.at(-1)?.drawn ?? []).map((f) => f.rect)).toEqual([[224, 208, 256, 48]]);
  });

  it('draws the export on the block the screen already shows, so a second Done saves and is not widened again', async () => {
    const s = studio(ladder);
    const next = await done({
      held: { current: undefined },
      doc: addOp(doc, redact()),
      block: JPEG_BLOCK,
      easel: s.easel,
    }).run;
    expect(next).toMatchObject({ kind: 'save', picture: { mime: 'image/jpeg' } });
  });

  it('keeps the dragged black-out on the screen when the image is refused as too large', async () => {
    const s = studio(() => 9e6);
    const h = held();
    const one = done({ held: h, easel: s.easel });
    expect(await one.run).toEqual({ kind: 'stay', block: 1, said: { tone: 'alert', text: TOO_LARGE_AFTER_EDIT } });
    expect(one.shown.at(-1)?.ops).toEqual([stroke, redact()]);
    expect(h.current).toBeUndefined();
    // Every attempt drew the secret black.
    for (const e of s.encoded) expect(black(e.drawn), String(e.encoding.mime)).toHaveLength(1);
  });

  it('keeps the dragged black-out on the screen when the browser cannot save the image', async () => {
    const failing = (size: { width: number; height: number }) => ({
      ...studio().easel(size),
      encode: async () => {
        throw new Error('toBlob gave nothing');
      },
    });
    const one = done({ easel: failing });
    expect(await one.run).toEqual({ kind: 'stay', block: 1, said: { tone: 'alert', text: SAVE_FAILED } });
    expect(one.shown.at(-1)?.ops).toEqual([stroke, redact()]);
  });

  it('keeps a widened block when the next Done is refused or fails', async () => {
    const s = studio(() => 9e6);
    const next = await done({ held: { current: undefined }, block: JPEG_BLOCK, easel: s.easel }).run;
    expect(next).toMatchObject({ kind: 'stay', block: JPEG_BLOCK });
  });

  it('closes with no marks, and hands back the saved image otherwise', async () => {
    const none = await done({ doc: EMPTY_DOC, held: { current: undefined }, easel: studio().easel }).run;
    expect(none).toEqual({ kind: 'close' });
    const saved = await done({ easel: studio(() => 6).easel }).run;
    expect(saved).toEqual({ kind: 'save', picture: { name: 'shot-edited.png', mime: 'image/png', data: 'BwcHBwcH' } });
  });

  it('refuses while a crop waits for Apply, and keeps the crop area', async () => {
    const box: Box = { kind: 'crop', rect: { x: 0, y: 0, width: 640, height: 400 } };
    const next = await done({ box, held: { current: undefined }, easel: studio().easel }).run;
    expect(next).toEqual({ kind: 'stay', block: 1, said: { tone: 'alert', text: APPLY_CROP_FIRST } });
  });
});

describe('what a finished drag does', () => {
  const doc = addOp(EMPTY_DOC, stroke);
  const at = (scale: number, box?: Box) => ({ doc, scale, box });

  it('blacks out an area dragged 4 CSS pixels or more each way, however few that is on the screen', () => {
    expect(DRAG_SLOP).toBe(4);
    // A photo shown whole on a phone, at a quarter of its size: a line of small print is 9 CSS px tall.
    const thin: Rect = { x: 100, y: 100, width: 600, height: 36 };
    const done = finishGesture({ kind: 'redact', from: { x: 100, y: 100 }, rect: thin }, at(0.25));
    expect(done).toEqual({ type: 'commit', doc: addOp(doc, redact(thin)), action: 'redact' });
    const least: Rect = { x: 0, y: 0, width: 16, height: 16 };
    expect(finishGesture({ kind: 'redact', from: { x: 0, y: 0 }, rect: least }, at(0.25)).type).toBe('commit');
  });

  it('blacks out nothing for a press or a drag under 4 CSS pixels, and says it was too small', () => {
    const tiny: Rect = { x: 0, y: 0, width: 15.9, height: 300 };
    expect(finishGesture({ kind: 'redact', from: { x: 0, y: 0 }, rect: tiny }, at(0.25))).toEqual({ type: 'tooSmall' });
    const flat: Rect = { x: 0, y: 0, width: 300, height: 3.9 };
    expect(finishGesture({ kind: 'redact', from: { x: 0, y: 0 }, rect: flat }, at(1))).toEqual({ type: 'tooSmall' });
    // Zoomed in, the same few image pixels are a drag of their own.
    expect(finishGesture({ kind: 'redact', from: { x: 0, y: 0 }, rect: flat }, at(2)).type).toBe('commit');
  });

  it('keeps a highlight', () => {
    const op = stroke as Extract<Op, { kind: 'stroke' }>;
    expect(finishGesture({ kind: 'stroke', op }, at(1))).toEqual({
      type: 'commit',
      doc: addOp(doc, op),
      action: 'highlight',
    });
  });

  it('keeps a crop area large enough to take by its handles, and puts back the one before otherwise', () => {
    expect(LEAST_BOX).toBe(16);
    const before: Box = { kind: 'crop', rect: { x: 0, y: 0, width: 500, height: 500 } };
    const g = { kind: 'crop' as const, from: { x: 0, y: 0 }, before };
    const small: Box = { kind: 'crop', rect: { x: 0, y: 0, width: 300, height: 60 } };
    expect(finishGesture(g, at(0.25, small))).toEqual({ type: 'box', box: before });
    expect(finishGesture(g, at(0.25, undefined))).toEqual({ type: 'box', box: before });
    const large: Box = { kind: 'crop', rect: { x: 0, y: 0, width: 300, height: 64 } };
    expect(finishGesture(g, at(0.25, large))).toEqual({ type: 'none' });
  });

  it('starts text where the image was pressed', () => {
    expect(finishGesture({ kind: 'place', at: { x: 40, y: 50 } }, at(1))).toEqual({
      type: 'draft',
      at: { x: 40, y: 50 },
    });
  });

  it('moves a label that was dragged, and opens one that was only pressed to be typed again', () => {
    const label: Op = {
      kind: 'text',
      x: 5,
      y: 5,
      text: 'a',
      color: '#111111',
      size: 20,
      width: 9,
      height: 24,
      baseline: 19,
    };
    const withLabel = addOp(EMPTY_DOC, label);
    const g = { kind: 'moveText' as const, index: 0, grip: { x: 1, y: 1 }, to: { x: 80, y: 90 }, moved: true };
    const moved = finishGesture(g, { doc: withLabel, scale: 1 });
    expect(moved).toMatchObject({ type: 'commit', action: 'move' });
    expect(moved.type === 'commit' && moved.doc.ops[0]).toMatchObject({ x: 80, y: 90 });
    expect(finishGesture({ ...g, moved: false }, { doc: withLabel, scale: 1 })).toEqual({ type: 'edit', index: 0 });
  });

  it('leaves the marks alone after moving or pinching the image', () => {
    expect(finishGesture({ kind: 'pan', last: { x: 0, y: 0 } }, at(1))).toEqual({ type: 'none' });
    const two: [{ x: number; y: number }, { x: number; y: number }] = [
      { x: 0, y: 0 },
      { x: 9, y: 9 },
    ];
    expect(finishGesture({ kind: 'pinch', last: two }, at(1))).toEqual({ type: 'none' });
  });
});

describe('closing the viewer', () => {
  const clean = { annotating: true, saving: false, doc: EMPTY_DOC, typed: '', box: undefined };

  it('just closes when nothing would be lost', () => {
    expect(closeAction(clean)).toBe('close');
    expect(closeAction({ ...clean, typed: '   ' })).toBe('close');
  });

  it('asks first when there are marks, words being typed, or a rectangle still being placed', () => {
    expect(closeAction({ ...clean, doc: addOp(EMPTY_DOC, stroke) })).toBe('ask');
    expect(closeAction({ ...clean, typed: 'Gate B12' })).toBe('ask');
    expect(closeAction({ ...clean, box: { kind: 'redact', rect: SECRET } })).toBe('ask');
    expect(closeAction({ ...clean, box: { kind: 'crop', rect: SECRET, moved: true } })).toBe('ask');
  });

  it('just closes with the crop area Crop starts with: choosing a tool is not a mark', () => {
    expect(closeAction({ ...clean, box: { kind: 'crop', rect: SECRET } })).toBe('close');
    expect(closeAction({ ...clean, box: { kind: 'crop', rect: SECRET, moved: false } })).toBe('close');
  });

  it('never asks about a sent image, which cannot be marked', () => {
    expect(closeAction({ ...clean, annotating: false, doc: addOp(EMPTY_DOC, stroke) })).toBe('close');
  });

  it('stays open while the image is being saved', () => {
    expect(closeAction({ ...clean, saving: true })).toBe('stay');
    expect(closeAction({ ...clean, saving: true, doc: addOp(EMPTY_DOC, stroke) })).toBe('stay');
  });
});
