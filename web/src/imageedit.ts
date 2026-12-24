/**
 * The decisions the image viewer makes, apart from its pointer and its canvas: what the canvas shows, what a
 * finished drag does, whether closing would lose anything, and what Done hands back. One rule runs through it:
 *
 * **What is drawn is what is sent.** The export is rendered from exactly the marks the canvas shows, the pending ones
 * included: the canvas and Done both draw through `drawShown`, the same marks and the same pending state, so the
 * image that replaces the attachment is what was on the screen. A rectangle to black out that is still being placed
 * or dragged is painted black on the screen, so Done blacks it out too; a drag Done ends is kept as a mark first
 * (keepDrag), so it stays on the screen whatever Done comes to. A crop still being placed is applied by Done
 * only when the preview already shows its result; this viewer's preview never does (it dims what the crop would cut,
 * over the whole image), so Done is refused with "Apply or cancel the crop first." until the owner settles it.
 */
import {
  type Action,
  addOp,
  type Doc,
  isDirty,
  moveText,
  type Op,
  type Point,
  type Rect,
  render,
  type Size,
  type Surface,
  visibleSize,
} from './annotate';
import {
  bytesBase64,
  drawingFor,
  type Encoding,
  editedName,
  type Picture,
  pickExport,
  redactionBlock,
  TOO_LARGE_AFTER_EDIT,
} from './attachment';

/** A rectangle being placed: a crop waiting for Apply, or an area to black out placed from the keyboard. */
export interface Box {
  kind: 'crop' | 'redact';
  rect: Rect;
  /** The owner dragged, resized or nudged it. A crop area Crop starts with is not; closing need not ask about it. */
  moved?: boolean;
}

type StrokeOp = Extract<Op, { kind: 'stroke' }>;

/** What is on the canvas beside the document's marks, for the moment. */
export interface Pending {
  /** The rectangle being placed. One to black out is painted black; a crop's frame is drawn over the image. */
  box?: Box;
  /** A highlight in the middle of its drag. */
  stroke?: StrokeOp;
  /** An area to black out in the middle of its drag. */
  redact?: Rect;
  /** A label being dragged to a new place. */
  move?: { index: number; to: Point };
  /** A label being typed again: the box for typing stands in its place. */
  hide?: number;
}

/**
 * The marks the canvas shows now: the document's, with whatever a drag or a rectangle being placed adds. The screen
 * draws these, and so does Done (exportEdit), so nothing can look blacked out and be sent as it was.
 */
export function shownOps(ops: Op[], pending: Pending): Op[] {
  let shown = ops;
  if (pending.move) {
    const op = shown[pending.move.index];
    if (op?.kind === 'text') shown = shown.with(pending.move.index, { ...op, ...pending.move.to });
  }
  if (pending.hide !== undefined) shown = shown.filter((_, i) => i !== pending.hide);
  if (pending.stroke) shown = [...shown, pending.stroke];
  if (pending.redact) shown = [...shown, { kind: 'redact', rect: pending.redact }];
  if (pending.box?.kind === 'redact') shown = [...shown, { kind: 'redact', rect: pending.box.rect }];
  return shown;
}

/** How drawShown draws: for the screen by the attachment's type, for Done by the encoding being tried. */
export interface Drawing {
  /** The attachment's type: the screen draws black-outs on the blocks of the first encoding it will be tried in. */
  mime: string;
  /** The font family text is drawn in: the page's own. */
  font?: string;
  /** The encoding Done is drawing for; the screen gives none. */
  encoding?: Encoding;
  /**
   * The least block black-outs are drawn on, for screen and Done alike: a JPEG's, once Done has found a screenshot
   * too large to send as a PNG (exportEdit's `widened`).
   */
  block?: number;
}

/**
 * Draws what shows, the marks and what is pending, over the working image. The screen's canvas and Done's both draw
 * through here, so they cannot differ: black-outs sit on the blocks of the encoding the image is saved in (a photo's
 * are a JPEG's 16-pixel blocks), and the screen shows all that will be black.
 */
export function drawShown(ctx: Surface, ops: Op[], pending: Pending, base: Size, how: Drawing): void {
  const drawing = how.encoding ? drawingFor(how.encoding) : { block: redactionBlock(how.mime) };
  render(shownOps(ops, pending), ctx, base, {
    font: how.font,
    ...drawing,
    block: Math.max(drawing.block, how.block ?? 1),
  });
}

/** What one pointer, or two, is in the middle of. */
export type Gesture =
  | { kind: 'pan'; last: Point }
  | { kind: 'pinch'; last: [Point, Point] }
  | { kind: 'stroke'; op: StrokeOp }
  /**
   * An area to black out being dragged from `from`. It has no `rect` until the pointer moves: a press alone draws
   * nothing on the screen, so it must add nothing to the image either.
   */
  | { kind: 'redact'; from: Point; rect?: Rect }
  | { kind: 'crop'; from: Point; before: Box | undefined }
  | { kind: 'place'; at: Point }
  | { kind: 'moveText'; index: number; grip: Point; to: Point; moved: boolean };

/** Where the viewer keeps the gesture in progress: its React ref, or a test's own object. */
export interface Held {
  current: Gesture | undefined;
}

/**
 * What shows beside the document's marks for the moment: what a drag is in the middle of, the rectangle being placed,
 * and the label at `hide` while it is being typed again.
 */
export function pendingOf(g: Gesture | undefined, box: Box | undefined, hide?: number): Pending {
  return {
    box,
    ...(g?.kind === 'stroke' ? { stroke: g.op } : {}),
    ...(g?.kind === 'redact' ? { redact: g.rect } : {}),
    ...(g?.kind === 'moveText' && g.moved ? { move: { index: g.index, to: g.to } } : {}),
    ...(hide === undefined ? {} : { hide }),
  };
}

/**
 * What Done keeps before it draws the export: the mark a drag is in the middle of (Done chosen from the keyboard, or
 * by a second finger) becomes one of the document's, one step undo takes back, and the drag ends there, so the
 * pointer's release does not add it a second time. Only the rectangle still being placed stays pending. Whatever Done
 * comes to, the mark is then on the screen: when nothing is saved (a screenshot `widened`, an image refused, an
 * encoder that failed) it is still shown, on the blocks the screen draws, and the next Done sends it black. Kept only
 * in what Done was handed, it would vanish from the screen and the next Done would send the secret as it was.
 */
export function keepDrag(doc: Doc, held: Held, box: Box | undefined): { doc: Doc; pending: Pending } {
  const g = held.current;
  held.current = undefined;
  return { doc: withGesture(doc, g), pending: { box } };
}

/** The document with what `g` shows on the screen made a mark; a drag that shows nothing leaves it as it is. */
function withGesture(doc: Doc, g: Gesture | undefined): Doc {
  switch (g?.kind) {
    case 'stroke':
      return addOp(doc, g.op);
    case 'redact':
      // However small once it has moved: it shows black, so it is kept black. A press alone shows nothing.
      return g.rect ? addOp(doc, { kind: 'redact', rect: g.rect }) : doc;
    case 'moveText':
      return g.moved ? moveText(doc, g.index, g.to) : doc;
    default:
      return doc;
  }
}

/** A press that moves less than this, in CSS pixels, is a press and not a drag. */
export const DRAG_SLOP = 4;
/** The smallest side a crop is given, in CSS pixels at the current zoom: its handles must not sit on each other. */
export const LEAST_BOX = 16;

/** What the viewer does when a drag ends. */
export type Outcome =
  | { type: 'none' }
  | { type: 'commit'; doc: Doc; action: Action }
  /** An area to black out that was a press, or too short a drag to tell from one. */
  | { type: 'tooSmall' }
  /** The crop area to show: the one before the drag, when the drag made none worth keeping. */
  | { type: 'box'; box: Box | undefined }
  /** Start typing at this point of the image. */
  | { type: 'draft'; at: Point }
  /** Type the label at this index again. */
  | { type: 'edit'; index: number };

/**
 * What a finished drag does to the marks. `scale` is the zoom, CSS pixels per image pixel, and `box` the crop area
 * the drag has drawn so far. An area to black out counts from 4 CSS pixels each way, whatever the zoom: on a phone
 * a photo is shown at a quarter of its size, and a line of small print in it is under 16 CSS pixels tall. A crop
 * needs 16, so its handles can each be taken.
 */
export function finishGesture(g: Gesture, now: { doc: Doc; scale: number; box?: Box }): Outcome {
  switch (g.kind) {
    case 'stroke':
      return { type: 'commit', doc: addOp(now.doc, g.op), action: 'highlight' };
    case 'redact': {
      const slop = DRAG_SLOP / now.scale;
      if (!g.rect || g.rect.width < slop || g.rect.height < slop) return { type: 'tooSmall' };
      return { type: 'commit', doc: addOp(now.doc, { kind: 'redact', rect: g.rect }), action: 'redact' };
    }
    case 'crop': {
      const least = Math.max(1, LEAST_BOX / now.scale);
      const made = now.box;
      if (!made || made.rect.width < least || made.rect.height < least) return { type: 'box', box: g.before };
      return { type: 'none' };
    }
    case 'place':
      return { type: 'draft', at: g.at };
    case 'moveText':
      if (g.moved) return { type: 'commit', doc: moveText(now.doc, g.index, g.to), action: 'move' };
      return { type: 'edit', index: g.index };
    default:
      return { type: 'none' };
  }
}

/**
 * What a request to close does (Escape, the X, a press outside, Cancel): close, ask first, or stay. It asks when
 * closing would lose something: marks, words being typed, an area to black out still being placed, or a crop area
 * the owner moved or resized. The area Crop starts with is only the tool chosen, not work. A sent image has nothing
 * to lose, and a save in progress is not interrupted.
 */
export function closeAction(now: {
  annotating: boolean;
  saving: boolean;
  doc: Doc;
  typed: string;
  box: Box | undefined;
}): 'close' | 'ask' | 'stay' {
  if (now.saving) return 'stay';
  if (!now.annotating) return 'close';
  const placing = now.box?.kind === 'redact' || now.box?.moved === true;
  return isDirty(now.doc) || now.typed.trim() !== '' || placing ? 'ask' : 'close';
}

export const APPLY_CROP_FIRST = 'Apply or cancel the crop first.';

/** Said when the encoder fails: once, and what to do next. */
export const SAVE_FAILED = 'The browser could not save the edited image. Choose Done to try again.';

/** Said in the hint line and the live region for an area to black out that was too small to tell from a press. */
export const TOO_SMALL_TO_BLACK_OUT =
  'That area was too small to black out. Drag across what to hide, or zoom in first.';

/**
 * Said when Done found it must save on coarser blocks than the screen showed, and now shows them: a notice, not an
 * error, since nothing went wrong and the owner has one thing to do.
 */
export const WIDER_BLACK_OUTS =
  'Not attached yet. As a PNG this image is too large, so it will be a JPEG, and its black-outs now reach the ' +
  'next 16-pixel line, as shown. Check them, then choose Done again.';

/** A canvas to draw the export on, and its encoder. The viewer gives a real one; a test gives a recorder. */
export interface Easel {
  ctx: Surface;
  encode(encoding: Encoding): Promise<Uint8Array>;
}

/** What Done comes to. */
export type Exported =
  /** No marks: the attachment stays as it is, bytes and name. */
  | { kind: 'unchanged' }
  | { kind: 'saved'; picture: Picture }
  /**
   * Nothing was saved: the image fits only in an encoding whose black-outs cover more than the screen showed (a
   * screenshot too large for a PNG). The screen is to draw them on `block` from now on, and the owner to look again.
   */
  | { kind: 'widened'; block: number; message: string }
  /** Nothing was saved and the attachment is untouched; `message` says what to do. */
  | { kind: 'refused'; message: string };

/**
 * Done: the image that replaces the attachment. It is drawShown, exactly as the canvas on screen draws it, done
 * on a fresh canvas of the visible size and encoded, so it has no layers, no metadata and nothing under a black
 * area. What is pending is on the screen, so it is in the image: a rectangle to black out still being placed or
 * dragged is black, and a highlight being drawn or a label being moved is where the screen shows it (Done can be
 * chosen from the keyboard, or by a second finger, in the middle of a drag). A crop waiting for Apply is not: the
 * screen still shows what it would cut, so Done is refused until it is applied or cancelled. The canvas is drawn
 * again for each kind of encoding tried (drawingFor), and an image that fits none at its full size is saved smaller,
 * from the finished drawing, so its black-outs shrink with it and still have nothing under them. One that fits
 * only on coarser blocks than the screen drew its black-outs on is not saved yet (`widened`): the screen shows those
 * blocks first.
 */
export async function exportEdit(edit: {
  /** The attachment as it is: its name and type decide the saved name and the encodings tried. */
  picture: Picture;
  /** The document's marks, with any text being typed already one of them. */
  ops: Op[];
  /** What the canvas shows beside the marks at the moment Done is chosen. */
  pending?: Pending;
  /** The least block the screen draws black-outs on (Drawing's `block`). */
  block?: number;
  /** The image the marks are drawn over, at its working size: what the canvas draws, with its width and height. */
  base: Size;
  /** How many base64 characters the saved image may be. */
  room: number;
  font?: string;
  easel: (size: Size) => Easel;
}): Promise<Exported> {
  const pending = edit.pending ?? {};
  if (pending.box?.kind === 'crop') return { kind: 'refused', message: APPLY_CROP_FIRST };
  const ops = shownOps(edit.ops, pending);
  if (!ops.length) return { kind: 'unchanged' };
  const easel = edit.easel(visibleSize(ops, edit.base));
  let drawnFor: Encoding['mime'] | undefined;
  let saved: Uint8Array | undefined;
  const mime = edit.picture.mime;
  const encoding = await pickExport(mime, edit.room, async (attempt) => {
    if (drawnFor !== attempt.mime) {
      drawShown(easel.ctx, edit.ops, pending, edit.base, {
        mime,
        font: edit.font,
        encoding: attempt,
        block: edit.block,
      });
      drawnFor = attempt.mime;
    }
    saved = await easel.encode(attempt);
    return saved.length;
  });
  if (!encoding || !saved) return { kind: 'refused', message: TOO_LARGE_AFTER_EDIT };
  // What is sent is what was shown: black-outs on coarser blocks than the screen's are shown before they are sent.
  const shown = Math.max(redactionBlock(mime), edit.block ?? 1);
  const needs = drawingFor(encoding).block;
  if (needs > shown && ops.some((op) => op.kind === 'redact')) {
    return { kind: 'widened', block: needs, message: WIDER_BLACK_OUTS };
  }
  const name = editedName(edit.picture.name, encoding.mime);
  return { kind: 'saved', picture: { name, mime: encoding.mime, data: bytesBase64(saved) } };
}

/** A line the viewer shows under the image: a refusal is an alert, the widened black-outs a notice. */
export interface Said {
  tone: 'alert' | 'notice';
  text: string;
}

/** What the viewer does once Done has its answer. */
export type DoneNext =
  /** There were no marks: the attachment stays as it is. */
  | { kind: 'close' }
  | { kind: 'save'; picture: Picture }
  /** Nothing was sent: the viewer stays open, draws black-outs on `block` from now on, and shows `said`. */
  | { kind: 'stay'; block: number; said: Said };

/**
 * Done, from what the viewer holds to what it does next. The drag Done ended is kept first (keepDrag) and handed to
 * `show` at once, so the screen keeps it while the export is drawn and after; the export is drawn on the block the
 * screen already uses; and an answer that saves nothing keeps the viewer open, on the block the screen must use now.
 */
export async function finishDone(now: {
  /** The marks, with any words being typed already one of them. */
  doc: Doc;
  held: Held;
  box: Box | undefined;
  /** The least block the screen draws black-outs on (Drawing's `block`). */
  block: number;
  picture: Picture;
  base: Size;
  room: number;
  font?: string;
  easel: (size: Size) => Easel;
  /** Takes the document Done keeps, the drag it ended included, to draw on the screen. */
  show: (doc: Doc) => void;
}): Promise<DoneNext> {
  const kept = keepDrag(now.doc, now.held, now.box);
  now.show(kept.doc);
  const stay = (said: Said, block = now.block): DoneNext => ({ kind: 'stay', block, said });
  try {
    const out = await exportEdit({
      picture: now.picture,
      ops: kept.doc.ops,
      pending: kept.pending,
      block: now.block,
      base: now.base,
      room: now.room,
      font: now.font,
      easel: now.easel,
    });
    switch (out.kind) {
      case 'unchanged':
        return { kind: 'close' };
      case 'saved':
        return { kind: 'save', picture: out.picture };
      case 'widened':
        return stay({ tone: 'notice', text: out.message }, out.block);
      default:
        return stay({ tone: 'alert', text: out.message });
    }
  } catch {
    return stay({ tone: 'alert', text: SAVE_FAILED });
  }
}
