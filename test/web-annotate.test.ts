import { describe, expect, it } from 'vitest';
import {
  addOp,
  announce,
  blockRect,
  canRedo,
  canUndo,
  cropOf,
  dragHandle,
  EMPTY_DOC,
  editText,
  HIGHLIGHT_ALPHA,
  hitText,
  inkSize,
  isDirty,
  JPEG_BLOCK,
  moveText,
  nudgeRect,
  type Op,
  pixelRect,
  REDACT_COLOR,
  rectFrom,
  rectKey,
  redo,
  render,
  resetDoc,
  resizeRect,
  STROKE_WIDTHS,
  TEXT_SIZES,
  undo,
  visibleSize,
} from '../web/src/annotate';

const IMAGE = { width: 800, height: 600 };
const IMAGE_LARGE = { width: 1280, height: 800 };

const stroke = (color = '#ffd60a'): Op => ({
  kind: 'stroke',
  color,
  width: 20,
  points: [
    { x: 10, y: 10 },
    { x: 60, y: 40 },
    { x: 90, y: 40 },
  ],
});
const redact = (x = 100, y = 100, width = 200, height = 50): Op => ({ kind: 'redact', rect: { x, y, width, height } });
const crop = (x: number, y: number, width: number, height: number): Op => ({
  kind: 'crop',
  rect: { x, y, width, height },
});
const text = (x = 300, y = 200): Op => ({
  kind: 'text',
  x,
  y,
  text: 'Look here',
  color: '#e5484d',
  size: 40,
  width: 180,
  height: 48,
  baseline: 38,
});

type Call = [name: string, ...args: unknown[]];

/**
 * A 2D context that only writes down what it is asked: each method call, and each property set as ['set', name,
 * value]. Vitest has no canvas, so the tests read the calls and their order instead of pixels.
 */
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

const named = (calls: Call[], name: string) => calls.filter((c) => c[0] === name);
const indexOfCall = (calls: Call[], match: (c: Call) => boolean) => calls.findIndex(match);
/** The value a property had when the call at `at` ran: its last set before that call. */
const valueAt = (calls: Call[], at: number, prop: string) =>
  calls.slice(0, at).findLast((c) => c[0] === 'set' && c[1] === prop)?.[2];

describe("the image document's history", () => {
  it('starts with no marks, nothing to undo and nothing to save', () => {
    expect(EMPTY_DOC.ops).toEqual([]);
    expect(canUndo(EMPTY_DOC)).toBe(false);
    expect(canRedo(EMPTY_DOC)).toBe(false);
    expect(isDirty(EMPTY_DOC)).toBe(false);
  });

  it('adds marks in order, and undo then redo walk back and forth through them', () => {
    const one = addOp(EMPTY_DOC, stroke());
    const two = addOp(one, redact());
    expect(two.ops.map((o) => o.kind)).toEqual(['stroke', 'redact']);
    expect(isDirty(two)).toBe(true);

    const back = undo(two);
    expect(back.doc.ops.map((o) => o.kind)).toEqual(['stroke']);
    expect(back.action).toBe('redact');
    expect(canRedo(back.doc)).toBe(true);

    const again = redo(back.doc);
    expect(again.doc.ops).toEqual(two.ops);
    expect(again.action).toBe('redact');
    expect(canRedo(again.doc)).toBe(false);
  });

  it('undo with nothing to undo, and redo with nothing to redo, change nothing', () => {
    expect(undo(EMPTY_DOC)).toEqual({ doc: EMPTY_DOC });
    expect(redo(EMPTY_DOC)).toEqual({ doc: EMPTY_DOC });
  });

  it('a new mark after an undo drops what could have been redone', () => {
    const doc = addOp(undo(addOp(addOp(EMPTY_DOC, stroke()), redact())).doc, text());
    expect(doc.ops.map((o) => o.kind)).toEqual(['stroke', 'text']);
    expect(canRedo(doc)).toBe(false);
  });

  it('never changes a document it was given', () => {
    const one = addOp(EMPTY_DOC, stroke());
    const frozen = JSON.stringify(one);
    addOp(one, redact());
    undo(one);
    resetDoc(one);
    expect(JSON.stringify(one)).toBe(frozen);
    expect(EMPTY_DOC.ops).toEqual([]);
  });

  it('Reset removes every mark as one step that undo brings back', () => {
    const marked = addOp(addOp(EMPTY_DOC, stroke()), crop(0, 0, 400, 300));
    const cleared = resetDoc(marked);
    expect(cleared.ops).toEqual([]);
    expect(isDirty(cleared)).toBe(false);
    const back = undo(cleared);
    expect(back.action).toBe('reset');
    expect(back.doc.ops).toEqual(marked.ops);
    // With no marks there is nothing to reset, so it adds no step.
    expect(resetDoc(EMPTY_DOC)).toBe(EMPTY_DOC);
  });

  it('moving text is its own step: undo puts the text back where it was', () => {
    const doc = addOp(addOp(EMPTY_DOC, stroke()), text(300, 200));
    const moved = moveText(doc, 1, { x: 20, y: 30 });
    expect(moved.ops[1]).toMatchObject({ kind: 'text', x: 20, y: 30, text: 'Look here' });
    expect(undo(moved)).toMatchObject({ action: 'move', doc: { ops: doc.ops } });
    // An index that is not text changes nothing.
    expect(moveText(doc, 0, { x: 1, y: 1 })).toBe(doc);
  });

  it('says what happened in plain words, for the live region', () => {
    expect(announce('highlight')).toBe('Highlighted');
    expect(announce('text')).toBe('Added text');
    expect(announce('move')).toBe('Moved text');
    expect(announce('redact')).toBe('Blacked out an area');
    expect(announce('crop')).toBe('Cropped the image');
    expect(announce('reset')).toBe('Removed every mark');
    expect(announce('highlight', 'undo')).toBe('Undid highlight');
    expect(announce('redact', 'undo')).toBe('Undid black out');
    expect(announce('crop', 'redo')).toBe('Redid crop');
    expect(announce('reset', 'undo')).toBe('Undid reset');
  });
});

describe('rectangles', () => {
  it('a drag in any direction is the same rectangle', () => {
    expect(rectFrom({ x: 50, y: 80 }, { x: 10, y: 20 })).toEqual({ x: 10, y: 20, width: 40, height: 60 });
    expect(rectFrom({ x: 10, y: 20 }, { x: 50, y: 80 })).toEqual({ x: 10, y: 20, width: 40, height: 60 });
  });

  it('a drag that leaves the picture stops at its edge', () => {
    const bounds = { x: 100, y: 100, width: 200, height: 100 };
    expect(rectFrom({ x: 150, y: 150 }, { x: 900, y: -50 }, bounds)).toEqual({
      x: 150,
      y: 100,
      width: 150,
      height: 50,
    });
  });

  it('covers every pixel it touches: edges move outward to whole pixels', () => {
    expect(pixelRect({ x: 10.4, y: 20.6, width: 30.2, height: 9.9 })).toEqual({ x: 10, y: 20, width: 31, height: 11 });
    expect(pixelRect({ x: 5, y: 6, width: 7, height: 8 })).toEqual({ x: 5, y: 6, width: 7, height: 8 });
  });

  it('nudges inside its bounds and stops at an edge without changing size', () => {
    const bounds = { x: 0, y: 0, width: 800, height: 600 };
    const r = { x: 100, y: 100, width: 200, height: 50 };
    expect(nudgeRect(r, 10, -5, bounds)).toEqual({ x: 110, y: 95, width: 200, height: 50 });
    expect(nudgeRect(r, 9000, 0, bounds)).toEqual({ x: 600, y: 100, width: 200, height: 50 });
    expect(nudgeRect(r, -9000, -9000, bounds)).toEqual({ x: 0, y: 0, width: 200, height: 50 });
  });

  it('resizes from its far corner, never smaller than the least size or larger than its bounds', () => {
    const bounds = { x: 0, y: 0, width: 800, height: 600 };
    const r = { x: 100, y: 100, width: 200, height: 50 };
    expect(resizeRect(r, 10, 20, bounds, 8)).toEqual({ x: 100, y: 100, width: 210, height: 70 });
    expect(resizeRect(r, -9000, -9000, bounds, 8)).toEqual({ x: 100, y: 100, width: 8, height: 8 });
    expect(resizeRect(r, 9000, 9000, bounds, 8)).toEqual({ x: 100, y: 100, width: 700, height: 500 });
  });

  it('a handle moves only its own edges, and cannot pass the opposite edge or the bounds', () => {
    const bounds = { x: 0, y: 0, width: 800, height: 600 };
    const r = { x: 100, y: 100, width: 200, height: 100 };
    expect(dragHandle(r, 'se', { x: 350, y: 260 }, bounds, 8)).toEqual({ x: 100, y: 100, width: 250, height: 160 });
    expect(dragHandle(r, 'nw', { x: 50, y: 40 }, bounds, 8)).toEqual({ x: 50, y: 40, width: 250, height: 160 });
    expect(dragHandle(r, 'e', { x: 200, y: 999 }, bounds, 8)).toEqual({ x: 100, y: 100, width: 100, height: 100 });
    expect(dragHandle(r, 'n', { x: -999, y: 150 }, bounds, 8)).toEqual({ x: 100, y: 150, width: 200, height: 50 });
    // Dragged past the opposite edge: it stops the least size short of it.
    expect(dragHandle(r, 'w', { x: 900, y: 0 }, bounds, 8)).toEqual({ x: 292, y: 100, width: 8, height: 100 });
    // Dragged out of the picture: it stops at the edge.
    expect(dragHandle(r, 'se', { x: 9000, y: 9000 }, bounds, 8)).toEqual({ x: 100, y: 100, width: 700, height: 500 });
  });
});

describe('placing a rectangle from the keyboard', () => {
  const bounds = { x: 0, y: 0, width: 800, height: 600 };
  const r = { x: 100, y: 100, width: 200, height: 100 };
  const key = (k: string, shiftKey = false) => rectKey({ key: k, shiftKey }, r, bounds);

  it('moves with the arrow keys, a hundredth of the longer side at a time', () => {
    expect(key('ArrowRight')).toEqual({ rect: { x: 108, y: 100, width: 200, height: 100 } });
    expect(key('ArrowUp')).toEqual({ rect: { x: 100, y: 92, width: 200, height: 100 } });
  });

  it('resizes with Shift and the arrow keys, from its far corner', () => {
    expect(key('ArrowRight', true)).toEqual({ rect: { x: 100, y: 100, width: 208, height: 100 } });
    expect(key('ArrowUp', true)).toEqual({ rect: { x: 100, y: 100, width: 200, height: 92 } });
  });

  it('is taken with Enter and dropped with Escape; other keys are not its own', () => {
    expect(key('Enter')).toEqual({ done: true });
    expect(key('Escape')).toEqual({ cancel: true });
    expect(key('a')).toBeUndefined();
    expect(key('Tab')).toBeUndefined();
  });

  it('moves by whole pixels even in a tiny image', () => {
    const tiny = { x: 0, y: 0, width: 20, height: 20 };
    expect(rectKey({ key: 'ArrowRight', shiftKey: false }, { x: 2, y: 2, width: 5, height: 5 }, tiny)).toEqual({
      rect: { x: 3, y: 2, width: 5, height: 5 },
    });
  });
});

describe('cropping', () => {
  it('shows the whole image until it is cropped, then the newest crop', () => {
    expect(cropOf([], IMAGE)).toEqual({ x: 0, y: 0, width: 800, height: 600 });
    expect(visibleSize([stroke()], IMAGE)).toEqual({ width: 800, height: 600 });
    const ops = [crop(100, 50, 400, 300), stroke(), crop(150, 100, 200, 100)];
    expect(cropOf(ops, IMAGE)).toEqual({ x: 150, y: 100, width: 200, height: 100 });
    expect(visibleSize(ops, IMAGE)).toEqual({ width: 200, height: 100 });
  });

  it('keeps a crop inside the image and on whole pixels, so the saved size is a whole number', () => {
    expect(cropOf([crop(-20.5, 10.2, 900, 100.4)], IMAGE)).toEqual({ x: 0, y: 10, width: 800, height: 101 });
  });

  it('keeps marks in image coordinates: a mark made after a crop still sits on the same pixels of the image', () => {
    const { ctx, calls } = recorder();
    // The stroke's points are where they are in the image, crop or no crop; the crop only moves the origin.
    render([crop(100, 50, 400, 300), stroke()], ctx, IMAGE);
    expect(named(calls, 'setTransform')[0]).toEqual(['setTransform', 1, 0, 0, 1, -100, -50]);
    expect(named(calls, 'moveTo')[0]).toEqual(['moveTo', 10, 10]);
    expect(named(calls, 'drawImage')[0]).toEqual(['drawImage', IMAGE, 0, 0, 800, 600]);
  });
});

describe('sizes that follow the image', () => {
  it('offers three highlighter widths and two text sizes, each a share of the longer visible side', () => {
    expect(STROKE_WIDTHS.map((w) => w.name)).toEqual(['Thin', 'Medium', 'Thick']);
    expect(TEXT_SIZES.map((s) => s.name)).toEqual(['Small', 'Large']);
    const photo = { width: 4000, height: 3000 };
    const widths = STROKE_WIDTHS.map((w) => inkSize(w, photo));
    expect(widths).toEqual([...widths].sort((a, b) => a - b));
    expect(new Set(widths).size).toBe(3);
    // The same choice is the same share of a small image, so a mark looks alike on both when each fits the window.
    expect(inkSize(STROKE_WIDTHS[1], { width: 1000, height: 400 })).toBe(inkSize(STROKE_WIDTHS[1], photo) / 4);
    expect(inkSize(TEXT_SIZES[1], photo)).toBeGreaterThan(inkSize(TEXT_SIZES[0], photo));
  });

  it('never goes below a size that can be seen, however small the image', () => {
    const icon = { width: 32, height: 32 };
    expect(inkSize(STROKE_WIDTHS[0], icon)).toBeGreaterThanOrEqual(2);
    expect(inkSize(TEXT_SIZES[0], icon)).toBeGreaterThanOrEqual(10);
  });
});

describe('finding text under a press', () => {
  it('finds the text whose box holds the point, the newest first, and nothing elsewhere', () => {
    const ops = [text(300, 200), stroke(), text(320, 210)];
    expect(hitText(ops, { x: 310, y: 205 })).toBe(0);
    expect(hitText(ops, { x: 400, y: 230 })).toBe(2);
    expect(hitText(ops, { x: 499, y: 257 })).toBe(2);
    expect(hitText(ops, { x: 10, y: 10 })).toBe(-1);
    expect(hitText([stroke(), redact()], { x: 150, y: 120 })).toBe(-1);
  });
});

describe('drawing the document', () => {
  it('draws the image first, then the marks in the order they were made', () => {
    const { ctx, calls } = recorder();
    render([stroke(), text()], ctx, IMAGE);
    const image = indexOfCall(calls, (c) => c[0] === 'drawImage');
    const line = indexOfCall(calls, (c) => c[0] === 'stroke');
    const words = indexOfCall(calls, (c) => c[0] === 'fillText');
    expect(image).toBeGreaterThan(-1);
    expect(image).toBeLessThan(line);
    expect(line).toBeLessThan(words);
  });

  it('draws a highlight as one translucent round-ended line through its points', () => {
    const { ctx, calls } = recorder();
    render([stroke('#34c759')], ctx, IMAGE);
    const at = indexOfCall(calls, (c) => c[0] === 'stroke');
    expect(HIGHLIGHT_ALPHA).toBeGreaterThan(0.2);
    expect(HIGHLIGHT_ALPHA).toBeLessThan(0.6);
    expect(valueAt(calls, at, 'globalAlpha')).toBe(HIGHLIGHT_ALPHA);
    expect(valueAt(calls, at, 'strokeStyle')).toBe('#34c759');
    expect(valueAt(calls, at, 'lineWidth')).toBe(20);
    expect(valueAt(calls, at, 'lineCap')).toBe('round');
    expect(valueAt(calls, at, 'lineJoin')).toBe('round');
    // One path and one stroke, so the line does not darken where it crosses itself.
    expect(named(calls, 'beginPath')).toHaveLength(1);
    expect(named(calls, 'stroke')).toHaveLength(1);
    expect(named(calls, 'lineTo').map((c) => c.slice(1))).toEqual([
      [60, 40],
      [90, 40],
    ]);
  });

  it('draws a press without a drag as a dot', () => {
    const { ctx, calls } = recorder();
    render([{ kind: 'stroke', color: '#ffd60a', width: 20, points: [{ x: 5, y: 6 }] }], ctx, IMAGE);
    expect(named(calls, 'moveTo')[0]).toEqual(['moveTo', 5, 6]);
    expect(named(calls, 'lineTo')[0]).toEqual(['lineTo', 5, 6]);
  });

  it('draws text opaque in its colour and size, on the baseline it was measured with', () => {
    const { ctx, calls } = recorder();
    render([text(300, 200)], ctx, IMAGE, { font: 'Instrument Sans, sans-serif' });
    const at = indexOfCall(calls, (c) => c[0] === 'fillText');
    expect(calls[at]).toEqual(['fillText', 'Look here', 300, 238]);
    expect(valueAt(calls, at, 'font')).toBe('600 40px Instrument Sans, sans-serif');
    expect(valueAt(calls, at, 'fillStyle')).toBe('#e5484d');
    expect(valueAt(calls, at, 'globalAlpha')).toBe(1);
    expect(valueAt(calls, at, 'textBaseline')).toBe('alphabetic');
  });

  it('paints a blacked-out area opaque black over whole pixels, whatever was set before it', () => {
    const { ctx, calls } = recorder();
    render([stroke(), { kind: 'redact', rect: { x: 100.5, y: 100.5, width: 20, height: 10 } }], ctx, IMAGE);
    const at = indexOfCall(calls, (c) => c[0] === 'fillRect');
    expect(calls[at]).toEqual(['fillRect', 100, 100, 21, 11]);
    expect(REDACT_COLOR).toBe('#000000');
    expect(valueAt(calls, at, 'fillStyle')).toBe(REDACT_COLOR);
    expect(valueAt(calls, at, 'globalAlpha')).toBe(1);
    expect(valueAt(calls, at, 'globalCompositeOperation')).toBe('source-over');
  });

  it('paints every blacked-out area after every other mark, so a highlight or text made later cannot show through', () => {
    const { ctx, calls } = recorder();
    render([redact(100, 100, 200, 50), stroke(), text(120, 110), redact(400, 300, 50, 50)], ctx, IMAGE);
    const last = (name: string) => calls.findLastIndex((c) => c[0] === name);
    const firstBlack = indexOfCall(calls, (c) => c[0] === 'fillRect');
    expect(named(calls, 'fillRect')).toHaveLength(2);
    expect(firstBlack).toBeGreaterThan(last('stroke'));
    expect(firstBlack).toBeGreaterThan(last('fillText'));
    expect(firstBlack).toBeGreaterThan(last('drawImage'));
    // Nothing is drawn after the last black rectangle.
    const after = calls.slice(last('fillRect') + 1).map((c) => c[0]);
    expect(after.filter((n) => ['stroke', 'fillText', 'drawImage', 'fill', 'clearRect'].includes(n))).toEqual([]);
  });

  it('leaves the context as it found it: every save has its restore', () => {
    const { ctx, calls } = recorder();
    render([stroke(), text(), redact(), crop(0, 0, 400, 300)], ctx, IMAGE);
    expect(named(calls, 'save').length).toBeGreaterThan(0);
    expect(named(calls, 'save')).toHaveLength(named(calls, 'restore').length);
  });

  it('a crop draws nothing of its own: it only moves the origin, and the canvas is its size', () => {
    const { ctx, calls } = recorder();
    render([crop(100, 50, 400, 300)], ctx, IMAGE);
    expect(named(calls, 'fillRect')).toEqual([]);
    expect(named(calls, 'stroke')).toEqual([]);
    expect(named(calls, 'setTransform')[0]).toEqual(['setTransform', 1, 0, 0, 1, -100, -50]);
  });
});

describe('a blacked-out area in an image saved as a JPEG', () => {
  // A JPEG is coded in blocks of up to 16 pixels, and a block that holds both black and picture comes back with
  // neither exact. The area is grown to the block lines, and by at least a pixel, so the pixels the owner covered
  // sit in blocks that are black all through, with a ring to take the colour that bleeds in from the next block.
  it('grows outward to the block lines, by at least one pixel on every side', () => {
    expect(JPEG_BLOCK).toBe(16);
    expect(blockRect({ x: 233, y: 217, width: 239, height: 37 }, { x: 0, y: 0 }, 16)).toEqual({
      x: 224,
      y: 208,
      width: 256,
      height: 48,
    });
    // Already on the lines: it still grows, since the outermost pixels of a block take colour from its neighbour.
    expect(blockRect({ x: 32, y: 48, width: 64, height: 16 }, { x: 0, y: 0 }, 16)).toEqual({
      x: 16,
      y: 32,
      width: 96,
      height: 48,
    });
  });

  it("counts the lines from the saved image's corner, which a crop moves", () => {
    expect(blockRect({ x: 233, y: 217, width: 239, height: 37 }, { x: 20, y: 60 }, 16)).toEqual({
      x: 228,
      y: 204,
      width: 256,
      height: 64,
    });
  });

  it('is the whole-pixel rectangle when the image is saved exactly, as a PNG is', () => {
    const r = { x: 10.4, y: 20.6, width: 30.2, height: 5.1 };
    expect(blockRect(r, { x: 0, y: 0 }, 1)).toEqual(pixelRect(r));
  });

  it('is drawn that way by render when told the block, on the screen and in the export alike', () => {
    const { ctx, calls } = recorder();
    render([crop(20, 60, 980, 500), redact(233, 217, 239, 37)], ctx, IMAGE_LARGE, { block: 16 });
    expect(named(calls, 'fillRect').at(-1)).toEqual(['fillRect', 228, 204, 256, 64]);
  });

  it('puts paper under the image when asked, since a JPEG has no see-through pixels', () => {
    const { ctx, calls } = recorder();
    render([crop(20, 60, 980, 500)], ctx, IMAGE_LARGE, { paper: '#ffffff' });
    const paper = indexOfCall(calls, (c) => c[0] === 'fillRect');
    expect(calls[paper]).toEqual(['fillRect', 20, 60, 980, 500]);
    expect(valueAt(calls, paper, 'fillStyle')).toBe('#ffffff');
    expect(paper).toBeLessThan(indexOfCall(calls, (c) => c[0] === 'drawImage'));
    const plain = recorder();
    render([], plain.ctx, IMAGE_LARGE);
    expect(named(plain.calls, 'fillRect')).toEqual([]);
  });
});

describe('typing a label again', () => {
  const first = text(300, 200);
  const doc = addOp(addOp(EMPTY_DOC, stroke()), first);

  it('replaces the label in its place, as one step that undo takes back', () => {
    const next = editText(doc, 1, { ...first, text: 'Look there', width: 200 } as Op);
    expect(next.ops).toHaveLength(2);
    expect(next.ops[1]).toMatchObject({ text: 'Look there', width: 200 });
    expect(undo(next).doc.ops[1]).toEqual(first);
    expect(undo(next).action).toBe('edit');
    expect(announce('edit')).toBe('Changed text');
    expect(announce('edit', 'undo')).toBe('Undid text change');
  });

  it('removes the label, as one step, when its words were all deleted', () => {
    const next = editText(doc, 1, undefined);
    expect(next.ops).toEqual([stroke()]);
    expect(undo(next).doc.ops[1]).toEqual(first);
  });

  it('changes nothing when the mark there is not text, or the words are the same', () => {
    expect(editText(doc, 0, first)).toBe(doc);
    expect(editText(doc, 1, { ...first } as Op)).toBe(doc);
  });
});
