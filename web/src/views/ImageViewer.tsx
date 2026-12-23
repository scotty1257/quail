import { Button } from '@astryxdesign/core/Button';
import { Dialog, DialogHeader } from '@astryxdesign/core/Dialog';
import { Spinner } from '@astryxdesign/core/Spinner';
import { Text } from '@astryxdesign/core/Text';

import {
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import {
  type Action,
  addOp,
  announce,
  canRedo,
  canUndo,
  cropOf,
  type Doc,
  dragHandle,
  EMPTY_DOC,
  editText,
  HANDLES,
  type Handle,
  HIGHLIGHT_INKS,
  hitText,
  inkSize,
  isDirty,
  nudgeRect,
  type Op,
  type Point,
  type Rect,
  rectFrom,
  rectKey,
  redo,
  resetDoc,
  type Size,
  STROKE_WIDTHS,
  TEXT_INKS,
  TEXT_LINE,
  TEXT_SIZES,
  textFont,
  undo,
} from '../annotate';
import { base64Bytes, type Encoding, imageRoom, type Picture, scaledNotice, workingSize } from '../attachment';
import { MoreVert } from '../icons';
import {
  type Box,
  closeAction,
  DRAG_SLOP,
  drawShown,
  type Easel,
  finishDone,
  finishGesture,
  type Gesture,
  LEAST_BOX,
  pendingOf,
  type Said,
  TOO_SMALL_TO_BLACK_OUT,
} from '../imageedit';
import {
  actualSize,
  fitView,
  isFitted,
  MAX_SCALE,
  panBy,
  pinch,
  resizeView,
  toImage,
  toScreen,
  type View,
  ZOOM_STEP,
  zoomAt,
  zoomLabel,
} from '../imageview';
import { AnnotateTools, stageKey, type ToolId, ToolOptions, ZoomControls } from './ImageTools';

/** The image as the viewer works on it: drawn once onto a canvas of the working size. */
interface Base {
  source: HTMLCanvasElement;
  width: number;
  height: number;
  /** Said under the image when it had to be scaled down to work on. */
  notice?: string;
}

/**
 * Decodes an image's bytes and draws them onto a canvas of the working size. The bytes never leave the page: they
 * are decoded from a Blob, and the one object URL this may make (for a type only an <img> can decode) is revoked as
 * soon as the image has loaded. Decoding applies the photo's EXIF orientation, and the canvas carries no metadata.
 */
async function loadBase(picture: Picture): Promise<Base> {
  const blob = new Blob([base64Bytes(picture.data)], { type: picture.mime === 'image/*' ? '' : picture.mime });
  const decoded = await decodeBlob(blob);
  try {
    const natural = { width: decoded.width, height: decoded.height };
    if (!natural.width || !natural.height) throw new Error('The image has no size.');
    const size = workingSize(natural);
    const source = document.createElement('canvas');
    source.width = size.width;
    source.height = size.height;
    const ctx = source.getContext('2d');
    if (!ctx) throw new Error('The browser gave no canvas to draw on.');
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(decoded.source, 0, 0, size.width, size.height);
    return { source, width: size.width, height: size.height, notice: scaledNotice(natural, size) };
  } finally {
    decoded.release();
  }
}

async function decodeBlob(blob: Blob): Promise<{ source: CanvasImageSource; release: () => void } & Size> {
  try {
    const bitmap = await createImageBitmap(blob);
    return { source: bitmap, width: bitmap.width, height: bitmap.height, release: () => bitmap.close() };
  } catch {
    const url = URL.createObjectURL(blob);
    try {
      const img = new Image();
      img.src = url;
      await img.decode();
      return { source: img, width: img.naturalWidth, height: img.naturalHeight, release: () => {} };
    } finally {
      URL.revokeObjectURL(url);
    }
  }
}

function encode(canvas: HTMLCanvasElement, encoding: Encoding): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error('The browser could not save the image.'))),
      encoding.mime,
      encoding.quality,
    );
  });
}

/**
 * Text being typed, before it is a mark. `x` and `y` are the box's top left, in image pixels. A label pressed to be
 * typed again carries its `index` in the marks, and keeps its own colour and size.
 */
interface Draft {
  x: number;
  y: number;
  text: string;
  index?: number;
  color?: string;
  size?: number;
}

/** A canvas of `size` to draw the export on, and its encoder (exportEdit). */
function canvasEasel(size: Size): Easel {
  const canvas = document.createElement('canvas');
  canvas.width = size.width;
  canvas.height = size.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('The browser gave no canvas to draw on.');
  return { ctx, encode: async (encoding) => new Uint8Array(await (await encode(canvas, encoding)).arrayBuffer()) };
}

/** A drag of the rectangle being placed, or of the text being typed, by its own handle. */
type OverlayDrag = { kind: 'box'; handle: Handle | 'move'; last: Point } | { kind: 'draft'; last: Point } | undefined;

/** The smallest font the box for typing is set in. Below 16px iOS Safari zooms the page when it takes focus. */
const LEAST_INPUT_FONT = 16;

const OPENING = 'Opening the image…';
const CANNOT_SHOW = 'This image cannot be shown here. It is still attached, and is sent as it is.';

const KEYS_VIEW =
  'Plus and minus zoom, 0 switches between the fit and actual size, and the arrow keys move a zoomed image.';
const KEYS_ANNOTATE = ' With Text, Black out or Crop chosen, Enter places it in the middle of the image.';

/**
 * Everything inside the viewer's dialog: the image on a canvas, zoom, and for an image still in the composer
 * (`onSave` given) the annotation tools with Done and Cancel. The component only wires pointer and key events to the
 * pure model (`annotate.ts`, `imageview.ts`) and draws what the model says: the canvas on screen and the image Done
 * hands back are both `render` of the same list of marks.
 */
export function ViewerPanel({
  image,
  onClose,
  onSave,
  room = imageRoom([]),
  closeRef,
}: {
  image: Picture;
  onClose: () => void;
  /** Takes the flattened image when the owner chooses Done. Without it the viewer only shows the image. */
  onSave?: (edited: Picture) => void;
  /** How many base64 characters the edited image may be: what one message's frame has left beside the others. */
  room?: number;
  /** Set to this panel's own close, which asks before dropping unsaved marks; the dialog's Escape and X call it. */
  closeRef?: RefObject<(() => void) | undefined>;
}): ReactNode {
  const annotating = onSave !== undefined;
  const [base, setBase] = useState<Base>();
  const [failed, setFailed] = useState(false);
  const [doc, setDoc] = useState<Doc>(EMPTY_DOC);
  const [tool, setTool] = useState<ToolId>('move');
  const [inks, setInks] = useState({ highlight: HIGHLIGHT_INKS[0].color, text: TEXT_INKS[0].color });
  const [levels, setLevels] = useState({ highlight: 1, text: 0 });
  const [stage, setStage] = useState<Size>({ width: 0, height: 0 });
  const [view, setView] = useState<View>({ scale: 1, x: 0, y: 0 });
  const [box, setBox] = useState<Box>();
  const [draft, setDraft] = useState<Draft>();
  const [said, setSaid] = useState('');
  const [asking, setAsking] = useState(false);
  const [saving, setSaving] = useState(false);
  /** What the last Done that saved nothing says: why, or what to check. */
  const [message, setMessage] = useState<Said>();
  /** The last area dragged to black out was too small to tell from a press: the hint line says so until the next. */
  const [tooSmall, setTooSmall] = useState(false);
  /** The least block black-outs are drawn on: a JPEG's once Done found a screenshot too large to send as a PNG. */
  const [block, setBlock] = useState(1);
  /** Bumped to draw the canvas again for a change that is not in state: a stroke or a rectangle mid-drag. */
  const [tick, setTick] = useState(0);

  const stageRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const keepRef = useRef<HTMLButtonElement>(null);
  const gesture = useRef<Gesture>(undefined);
  const pointers = useRef(new Map<number, Point>());
  const overlayDrag = useRef<OverlayDrag>(undefined);
  const frame = useRef(0);
  const family = useRef('sans-serif');
  const stageNow = useRef(stage);
  stageNow.current = stage;
  /** The stage's size at the last layout, to tell whether the image was fitted before the window changed. */
  const stageBefore = useRef(stage);
  const docNow = useRef(doc);
  docNow.current = doc;
  const boxNow = useRef(box);
  boxNow.current = box;
  const toolNow = useRef(tool);
  toolNow.current = tool;
  const hintId = useId();
  /** A phone or tablet: the hints say to pinch, not to hold a key and scroll. */
  const [coarse] = useState(() => globalThis.matchMedia?.('(pointer: coarse)').matches ?? false);

  const crop = base ? cropOf(doc.ops, base) : { x: 0, y: 0, width: 0, height: 0 };
  const content: Size = { width: crop.width, height: crop.height };
  const textSize = base ? inkSize(TEXT_SIZES[levels.text], content) : 0;
  const leastBox = Math.max(1, LEAST_BOX / view.scale);

  // The image is decoded once, when the viewer opens on it.
  useEffect(() => {
    let live = true;
    loadBase(image).then(
      (loaded) => live && setBase(loaded),
      () => live && setFailed(true),
    );
    return () => {
      live = false;
    };
  }, [image]);

  // The stage is measured as it is laid out and whenever the window changes; the font is the page's own.
  useLayoutEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    family.current = getComputedStyle(el).fontFamily || 'sans-serif';
    // The canvas only draws a face that has loaded; the first text must not fall back to another one.
    // Once it has, the canvas is drawn again in it.
    void document.fonts
      ?.load(textFont(16, family.current))
      .then(() => setTick((t) => t + 1))
      .catch(() => {});
    const measure = () => setStage({ width: el.clientWidth, height: el.clientHeight });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // A new image, and a crop or its undo, start from the image fitted whole.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the fit follows what shows, not every render's objects.
  useLayoutEffect(() => {
    if (base) setView(fitView(content, stageNow.current));
  }, [base, content.width, content.height]);

  // A resized window (or a phone's keyboard) keeps a fitted image fitted and a zoomed one where it was.
  // biome-ignore lint/correctness/useExhaustiveDependencies: this follows the stage's size alone.
  useLayoutEffect(() => {
    // Read now: React runs the function below later, after the line that records the new size.
    const before = stageBefore.current;
    stageBefore.current = stage;
    if (base) setView((v) => resizeView(v, content, before, stage));
  }, [stage.width, stage.height]);

  // Drawn when what shows changes: the document, the pending rectangle, a drag's progress (each move bumps `tick`), a
  // label opened to be typed again. Moving or zooming the image only moves the canvas, so it is not drawn again.
  // biome-ignore lint/correctness/useExhaustiveDependencies: these are what the drawing reads; the view is not one.
  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !base) return;
    if (canvas.width !== content.width) canvas.width = content.width;
    if (canvas.height !== content.height) canvas.height = content.height;
    const ctx = canvas.getContext('2d');
    // Drawn as Done draws it, black-outs on the saved encoding's blocks, so the screen shows all they cover.
    const pending = pendingOf(gesture.current, box, draft?.index);
    if (ctx) drawShown(ctx, doc.ops, pending, base.source, { mime: image.mime, font: family.current, block });
  }, [base, doc.ops, box, tick, draft?.index, content.width, content.height, image.mime, block]);

  /** Asks for one redraw at the next frame, however many pointer moves arrive before it. */
  function redraw() {
    if (frame.current) return;
    frame.current = requestAnimationFrame(() => {
      frame.current = 0;
      setTick((t) => t + 1);
    });
  }
  useEffect(() => () => cancelAnimationFrame(frame.current), []);

  function commit(next: Doc, action: Action) {
    setDoc(next);
    setSaid(announce(action));
    setMessage(undefined);
    setTooSmall(false);
  }

  /** Measures a line of text as the canvas will draw it, so the mark knows its own box. */
  function measureText(text: string, size: number): { width: number; baseline: number } {
    const ctx = canvasRef.current?.getContext('2d');
    if (!ctx) return { width: text.length * size * 0.6, baseline: size };
    ctx.save();
    ctx.font = textFont(size, family.current);
    const m = ctx.measureText(text);
    ctx.restore();
    const ascent = m.fontBoundingBoxAscent ?? m.actualBoundingBoxAscent ?? size * 0.8;
    const descent = m.fontBoundingBoxDescent ?? m.actualBoundingBoxDescent ?? size * 0.2;
    // Where CSS puts the baseline of a line this tall, so the mark lands where it was typed.
    return { width: m.width, baseline: (size * TEXT_LINE - (ascent + descent)) / 2 + ascent };
  }

  /**
   * The marks with the text being typed as a mark too, when it has words. A label typed again replaces the one it
   * was, or goes when its words were all deleted.
   */
  function withDraft(current: Doc): Doc {
    if (!draft) return current;
    const text = draft.text.trim();
    const size = draft.size ?? textSize;
    const m = measureText(text, size);
    const label: Op = {
      kind: 'text',
      x: draft.x,
      y: draft.y,
      text,
      color: draft.color ?? inks.text,
      size,
      width: m.width,
      height: size * TEXT_LINE,
      baseline: m.baseline,
    };
    if (draft.index !== undefined) return editText(current, draft.index, text ? label : undefined);
    return text ? addOp(current, label) : current;
  }

  function commitDraft() {
    const next = withDraft(doc);
    const edited = draft?.index !== undefined;
    setDraft(undefined);
    if (next !== doc) commit(next, edited ? 'edit' : 'text');
  }

  /** Opens a label to be typed again, in its own place, colour and size. */
  function editLabel(index: number) {
    const op = doc.ops[index];
    if (op?.kind !== 'text') return;
    setDraft({ x: op.x, y: op.y, text: op.text, index, color: op.color, size: op.size });
  }

  function startDraft(at?: Point) {
    const height = textSize * TEXT_LINE;
    // From the keyboard there is no press to place it at: it starts in the middle of what shows.
    const origin = at ?? { x: crop.x + crop.width / 2 - textSize * 2, y: crop.y + crop.height / 2 };
    setDraft({ x: origin.x, y: origin.y - height / 2, text: '' });
  }
  // The box for typing takes the keyboard as soon as it is there.
  const drafting = draft !== undefined;
  // In the layout pass, so it is still inside the press that placed it: a phone only then shows its keyboard.
  useLayoutEffect(() => {
    if (drafting) inputRef.current?.focus({ preventScroll: true });
  }, [drafting]);

  function centreBox(kind: Box['kind']): Rect {
    // A crop starts a little inside what shows, so every handle can be seen; an area to black out starts small.
    const inset = kind === 'crop' ? 0.1 : 0.375;
    return {
      x: crop.x + crop.width * inset,
      y: crop.y + crop.height * inset,
      width: crop.width * (1 - inset * 2),
      height: crop.height * (1 - inset * 2),
    };
  }

  function placeBox(kind: Box['kind']) {
    setBox({ kind, rect: centreBox(kind) });
  }
  // A rectangle being placed takes the keyboard: the arrow keys are how it is adjusted.
  const boxKind = box?.kind;
  useEffect(() => {
    if (boxKind) boxRef.current?.focus({ preventScroll: true });
  }, [boxKind]);

  function applyBox() {
    if (!box) return;
    setBox(undefined);
    commit(addOp(doc, { kind: box.kind, rect: box.rect }), box.kind);
    if (box.kind === 'crop') setTool('move');
    canvasRef.current?.focus({ preventScroll: true });
  }

  function cancelBox() {
    const wasCrop = box?.kind === 'crop';
    setBox(undefined);
    if (wasCrop) setTool('move');
    canvasRef.current?.focus({ preventScroll: true });
  }

  // The toolbars are memoised and keep the callbacks below; this ref lets those reach the newest render's functions.
  const handlers = useRef({ commitDraft, centreBox, applyBox, cancelBox });
  handlers.current = { commitDraft, centreBox, applyBox, cancelBox };

  const chooseTool = useCallback((next: ToolId) => {
    // Text being typed is kept when another tool is chosen; a rectangle being placed belongs to its tool and goes.
    handlers.current.commitDraft();
    setTool(next);
    setAsking(false);
    setTooSmall(false);
    setBox(next === 'crop' ? { kind: 'crop', rect: handlers.current.centreBox('crop') } : undefined);
  }, []);

  /** One step back or forward; a rectangle being placed belongs to the state it was started in, so it goes. */
  const step = useCallback((how: 'undo' | 'redo') => {
    const result = (how === 'undo' ? undo : redo)(docNow.current);
    if (!result.action) return;
    docNow.current = result.doc;
    setDoc(result.doc);
    setBox(undefined);
    setSaid(announce(result.action, how));
  }, []);
  const undoStep = useCallback(() => step('undo'), [step]);
  const redoStep = useCallback(() => step('redo'), [step]);
  const resetAll = useCallback(() => {
    setDraft(undefined);
    setBox(undefined);
    setDoc(resetDoc(docNow.current));
    setSaid(announce('reset'));
  }, []);

  const setInk = useCallback((color: string) => setInks((now) => pickFor(toolNow.current, now, color)), []);
  const setLevel = useCallback((level: number) => setLevels((now) => pickFor(toolNow.current, now, level)), []);
  const applyCrop = useCallback(() => handlers.current.applyBox(), []);
  const cancelCrop = useCallback(() => handlers.current.cancelBox(), []);

  /** Closing with anything unsaved (marks, words, a rectangle being placed) asks once; otherwise it just closes. */
  function requestClose() {
    const action = closeAction({ annotating, saving, doc, typed: draft?.text ?? '', box });
    if (action === 'ask') return setAsking(true);
    if (action === 'close') onClose();
  }
  useEffect(() => {
    if (!closeRef) return;
    closeRef.current = requestClose;
    return () => {
      closeRef.current = undefined;
    };
  });
  useEffect(() => {
    if (asking) keepRef.current?.focus();
  }, [asking]);
  /** Back to the marks: the question goes, and the keyboard returns to the image. */
  function keepEditing() {
    setAsking(false);
    canvasRef.current?.focus({ preventScroll: true });
  }

  /**
   * Done: finishDone renders what the canvas shows (the marks, words being typed, a rectangle to black out still being
   * placed, and whatever a drag is in the middle of, kept as a mark) onto a fresh canvas, and that canvas, encoded,
   * takes the attachment's place. With no marks the attachment stays as it was; an image too large, or a crop not yet
   * applied, is refused in words and the attachment is kept.
   */
  async function save(): Promise<void> {
    if (!base || !onSave || saving) return;
    // The label being typed again is one of these marks now, so it is no longer hidden.
    const final = withDraft(doc);
    setDraft(undefined);
    setSaving(true);
    setMessage(undefined);
    try {
      const next = await finishDone({
        doc: final,
        held: gesture,
        box,
        block,
        picture: image,
        base: base.source,
        room,
        font: family.current,
        easel: canvasEasel,
        show: (kept) => {
          if (kept !== doc) setDoc(kept);
          redraw();
        },
      });
      if (next.kind === 'close') return onClose();
      if (next.kind === 'save') return onSave(next.picture);
      // Nothing is sent yet: the screen draws the black-outs on the block Done needs, and the owner looks again.
      setBlock(next.block);
      setMessage(next.said);
      // A notice is read out by the viewer's own polite live region; an alert speaks for itself.
      if (next.said.tone === 'notice') setSaid(next.said.text);
    } finally {
      setSaving(false);
    }
  }

  const stagePoint = (e: { clientX: number; clientY: number }): Point => {
    const rect = stageRef.current?.getBoundingClientRect();
    return { x: e.clientX - (rect?.left ?? 0), y: e.clientY - (rect?.top ?? 0) };
  };
  const imagePoint = (p: Point): Point => toImage(view, crop, p);

  function onPointerDown(e: ReactPointerEvent<HTMLDivElement>) {
    if (!base || saving) return;
    // The left button draws; the middle one always moves the image. Touch and pen report button 0.
    if (e.button !== 0 && e.button !== 1) return;
    const p = stagePoint(e);
    e.currentTarget.setPointerCapture(e.pointerId);
    pointers.current.set(e.pointerId, p);
    if (pointers.current.size === 2) {
      // A second finger turns whatever the first began into a pinch; a half-drawn mark is dropped, not kept.
      const [a, b] = [...pointers.current.values()];
      const g = gesture.current;
      if (g?.kind === 'crop') setBox(g.before);
      gesture.current = { kind: 'pinch', last: [a, b] };
      return redraw();
    }
    if (pointers.current.size > 2) return;
    const at = imagePoint(p);
    const active = annotating && e.button === 0 ? tool : 'move';
    if (active !== 'text') canvasRef.current?.focus({ preventScroll: true });
    switch (active) {
      case 'move':
        gesture.current = { kind: 'pan', last: p };
        return;
      case 'highlight': {
        const width = inkSize(STROKE_WIDTHS[levels.highlight], content);
        gesture.current = { kind: 'stroke', op: { kind: 'stroke', points: [at], color: inks.highlight, width } };
        return redraw();
      }
      case 'redact':
        setBox(undefined);
        // No rectangle until the pointer moves: a press alone shows nothing, so Done mid-press adds nothing.
        gesture.current = { kind: 'redact', from: at };
        return;
      case 'crop':
        gesture.current = { kind: 'crop', from: at, before: box };
        return;
      case 'text': {
        // The press must not take the keyboard from the box being typed in before its words are kept.
        e.preventDefault();
        // A label being typed again is kept as it now reads, its words deleted or not.
        if (draft?.text.trim() || draft?.index !== undefined) return commitDraft();
        const index = hitText(doc.ops, at);
        const op = doc.ops[index];
        gesture.current =
          op?.kind === 'text'
            ? {
                kind: 'moveText',
                index,
                grip: { x: at.x - op.x, y: at.y - op.y },
                to: { x: op.x, y: op.y },
                moved: false,
              }
            : { kind: 'place', at };
        return;
      }
    }
  }

  function onPointerMove(e: ReactPointerEvent<HTMLDivElement>) {
    const before = pointers.current.get(e.pointerId);
    const g = gesture.current;
    if (!before || !g) return;
    const p = stagePoint(e);
    pointers.current.set(e.pointerId, p);
    switch (g.kind) {
      case 'pinch': {
        if (pointers.current.size < 2) return;
        const [a, b] = [...pointers.current.values()];
        const last = g.last;
        g.last = [a, b];
        return setView((v) => pinch(v, last, [a, b], content, stage));
      }
      case 'pan': {
        const last = g.last;
        g.last = p;
        return setView((v) => panBy(v, p.x - last.x, p.y - last.y, content, stage));
      }
      case 'stroke': {
        // A fast drag reports several positions per frame; taking them all keeps the line round.
        const events = e.nativeEvent.getCoalescedEvents?.() ?? [];
        for (const each of events.length ? events : [e.nativeEvent]) g.op.points.push(imagePoint(stagePoint(each)));
        return redraw();
      }
      case 'redact':
        g.rect = rectFrom(g.from, imagePoint(p), crop);
        return redraw();
      case 'crop':
        return setBox({ kind: 'crop', rect: rectFrom(g.from, imagePoint(p), crop), moved: true });
      case 'moveText': {
        const at = imagePoint(p);
        g.to = { x: at.x - g.grip.x, y: at.y - g.grip.y };
        g.moved ||= movedFar(g, doc.ops, view.scale);
        return redraw();
      }
      default:
        return;
    }
  }

  function onPointerUp(e: ReactPointerEvent<HTMLDivElement>) {
    if (!pointers.current.delete(e.pointerId)) return;
    const g = gesture.current;
    if (!g) return;
    if (g.kind === 'pinch') {
      // The finger left on the glass does not start a mark: lifting one of two is the end of the pinch.
      gesture.current = undefined;
      return;
    }
    gesture.current = undefined;
    const outcome = finishGesture(g, { doc, scale: view.scale, box: boxNow.current });
    switch (outcome.type) {
      case 'commit':
        return commit(outcome.doc, outcome.action);
      case 'tooSmall':
        // Nothing is blacked out; the redraw takes the preview away, and the hint line and live region say why.
        setTooSmall(true);
        setSaid(TOO_SMALL_TO_BLACK_OUT);
        return redraw();
      case 'box':
        return setBox(outcome.box);
      case 'draft':
        return startDraft(outcome.at);
      case 'edit':
        return editLabel(outcome.index);
      default:
        return redraw();
    }
  }

  function onPointerCancel(e: ReactPointerEvent<HTMLDivElement>) {
    pointers.current.delete(e.pointerId);
    const g = gesture.current;
    gesture.current = undefined;
    if (g?.kind === 'crop') setBox(g.before);
    redraw();
  }

  // The wheel zooms with Ctrl or ⌘ held (a trackpad pinch arrives that way) and otherwise moves a zoomed image. It is
  // listened for natively: React's wheel listener is passive, and this one must stop the page from zooming too.
  const wheel = useRef<(e: WheelEvent) => void>(() => {});
  wheel.current = (e: WheelEvent) => {
    if (!base) return;
    e.preventDefault();
    if (e.ctrlKey || e.metaKey) {
      const at = stagePoint(e);
      return setView((v) => zoomAt(v, Math.exp(-e.deltaY * 0.01), at, content, stage));
    }
    setView((v) => panBy(v, -e.deltaX, -e.deltaY, content, stage));
  };
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => wheel.current(e);
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, []);

  const centre: Point = { x: stage.width / 2, y: stage.height / 2 };
  const fitted = isFitted(view, content, stage);
  const fits = fitView(content, stage).scale >= 1;
  const zoomBy = (factor: number, at = centre) => setView((v) => zoomAt(v, factor, at, content, stage));
  const toggleFit = () => setView((v) => (fitted ? actualSize(v, content, stage) : fitView(content, stage)));

  function onKeyDown(e: ReactKeyboardEvent<HTMLDivElement>) {
    if (e.defaultPrevented || !base) return;
    // In the box for typing, every key is text; its own handler takes Enter and Escape.
    if (e.target instanceof HTMLInputElement) return;
    const action = stageKey(e, tool);
    if (annotating && (action.type === 'undo' || action.type === 'redo')) {
      e.preventDefault();
      return action.type === 'undo' ? undoStep() : redoStep();
    }
    // The other keys belong to the image; on a toolbar the arrow keys move between its buttons.
    if (e.target !== canvasRef.current) return;
    switch (action.type) {
      case 'zoom':
        e.preventDefault();
        return zoomBy(action.factor);
      case 'toggleFit':
        e.preventDefault();
        return toggleFit();
      case 'pan':
        e.preventDefault();
        return setView((v) => panBy(v, action.dx, action.dy, content, stage));
      case 'place':
        if (!annotating) return;
        e.preventDefault();
        if (tool === 'text') return startDraft();
        return placeBox(tool === 'crop' ? 'crop' : 'redact');
      default:
        return;
    }
  }

  function onBoxKey(e: ReactKeyboardEvent<HTMLDivElement>) {
    if (!box) return;
    const result = rectKey(e, box.rect, crop);
    if (!result) return;
    // Handled here: Escape must drop the rectangle, not close the viewer, and an arrow must not move the image.
    e.preventDefault();
    e.stopPropagation();
    if ('rect' in result) return setBox({ kind: box.kind, rect: result.rect, moved: true });
    if ('done' in result) return applyBox();
    cancelBox();
  }

  function onOverlayDown(e: ReactPointerEvent<HTMLElement>, drag: NonNullable<OverlayDrag>) {
    if (e.button !== 0) return;
    // The stage must not take this press as the start of a new mark.
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    overlayDrag.current = drag;
  }

  function onOverlayMove(e: ReactPointerEvent<HTMLElement>) {
    const drag = overlayDrag.current;
    if (!drag || !e.currentTarget.hasPointerCapture(e.pointerId)) return;
    const p = stagePoint(e);
    const dx = (p.x - drag.last.x) / view.scale;
    const dy = (p.y - drag.last.y) / view.scale;
    drag.last = p;
    if (drag.kind === 'draft') return setDraft((d) => d && { ...d, x: d.x + dx, y: d.y + dy });
    const handle = drag.handle;
    setBox(
      (b) =>
        b && {
          kind: b.kind,
          moved: true,
          rect:
            handle === 'move'
              ? nudgeRect(b.rect, dx, dy, crop)
              : dragHandle(b.rect, handle, imagePoint(p), crop, leastBox),
        },
    );
  }

  function onOverlayUp(e: ReactPointerEvent<HTMLElement>) {
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
    overlayDrag.current = undefined;
  }

  function onDraftKey(e: ReactKeyboardEvent<HTMLElement>) {
    if (e.nativeEvent.isComposing) return;
    if (e.key === 'Enter') {
      e.preventDefault();
      commitDraft();
      return canvasRef.current?.focus({ preventScroll: true });
    }
    if (e.key === 'Escape') {
      // Escape drops the text being typed, not the whole viewer.
      e.preventDefault();
      setDraft(undefined);
      return canvasRef.current?.focus({ preventScroll: true });
    }
    // Alt with an arrow moves the text before it is kept; a bare arrow moves the caret, as in any text box.
    const step = (e.shiftKey ? 10 : 1) * Math.max(1, Math.round(Math.max(crop.width, crop.height) / 100));
    const by: Record<string, Point> = {
      ArrowLeft: { x: -step, y: 0 },
      ArrowRight: { x: step, y: 0 },
      ArrowUp: { x: 0, y: -step },
      ArrowDown: { x: 0, y: step },
    };
    const move = by[e.key];
    if (!move || !(e.altKey || e.currentTarget instanceof HTMLButtonElement)) return;
    e.preventDefault();
    setDraft((d) => d && { ...d, x: d.x + move.x, y: d.y + move.y });
  }

  const cursor =
    !annotating || tool === 'move' ? (fitted && fits ? 'default' : 'grab') : tool === 'text' ? 'text' : 'crosshair';
  const shown = toScreen(view, crop, crop);
  const boxAt = box && toScreen(view, crop, box.rect);
  const draftAt = draft && toScreen(view, crop, draft);
  // The box for typing is set at 16px or more, so iOS does not zoom the page and small text can be read while it is
  // typed; the mark it becomes is drawn at its own size, which may be smaller.
  // A label typed again keeps its own size and colour.
  const draftSize = draft?.size ?? textSize;
  const draftInk = draft?.color ?? inks.text;
  const drawnFont = draftSize * view.scale;
  const inputFont = Math.max(LEAST_INPUT_FONT, drawnFont);
  // The words are measured at the size they are typed in, which is the size they are drawn at or larger.
  const draftWidth = draft
    ? (Math.max(measureText(draft.text || 'Text', draftSize).width, draftSize) * view.scale * inputFont) / drawnFont
    : 0;

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: keys pressed anywhere in the viewer reach undo and redo here.
    <div className="viewer" data-tool={annotating ? tool : 'move'} onKeyDown={onKeyDown}>
      {annotating && (
        <AnnotateTools
          tool={tool}
          onTool={chooseTool}
          canUndo={canUndo(doc)}
          canRedo={canRedo(doc)}
          canReset={isDirty(doc)}
          onUndo={undoStep}
          onRedo={redoStep}
          onReset={resetAll}
        />
      )}
      {annotating && (
        <ToolOptions
          tool={tool}
          ink={tool === 'text' ? inks.text : inks.highlight}
          level={tool === 'text' ? levels.text : levels.highlight}
          onInk={setInk}
          onLevel={setLevel}
          cropping={box?.kind === 'crop'}
          notice={tooSmall && tool === 'redact' ? TOO_SMALL_TO_BLACK_OUT : undefined}
          coarse={coarse}
          onApplyCrop={applyCrop}
          onCancelCrop={cancelCrop}
        />
      )}
      {/* biome-ignore lint/a11y/noStaticElementInteractions: the stage takes the pointer for the canvas in it, which is what has the keyboard and the name. */}
      <div
        ref={stageRef}
        className="viewer-stage"
        data-cursor={cursor}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerCancel}
        onDoubleClick={(e) => {
          if (annotating && tool !== 'move') return;
          const at = stagePoint(e);
          setView((v) => (fitted ? zoomAt(v, 1 / v.scale, at, content, stage) : fitView(content, stage)));
        }}
      >
        <canvas
          ref={canvasRef}
          className="viewer-canvas"
          // Past 100% each pixel of the image shows as a square, so a blacked-out edge reads sharp, not blurred.
          data-magnified={view.scale > 1 ? '' : undefined}
          role="img"
          aria-label={image.name}
          aria-describedby={hintId}
          // Focusable: the image takes the keys that zoom, move and mark it.
          tabIndex={0}
          hidden={!base}
          style={{
            width: `${content.width * view.scale}px`,
            height: `${content.height * view.scale}px`,
            transform: `translate(${shown.x}px, ${shown.y}px)`,
          }}
        />
        {box && boxAt && (
          // biome-ignore lint/a11y/useSemanticElements: a fieldset cannot be placed and sized over the image.
          <div
            ref={boxRef}
            className="viewer-box"
            data-kind={box.kind}
            role="group"
            // biome-ignore lint/a11y/noNoninteractiveTabindex: the rectangle takes the arrow keys that place it.
            tabIndex={0}
            aria-label={`${box.kind === 'crop' ? 'Crop area' : 'Area to black out'}, ${Math.round(box.rect.width)} by ${Math.round(box.rect.height)} pixels. Arrow keys move it, Shift and an arrow key resize it, Enter ${box.kind === 'crop' ? 'crops' : 'blacks it out'}, Escape cancels.`}
            style={{
              width: `${box.rect.width * view.scale}px`,
              height: `${box.rect.height * view.scale}px`,
              transform: `translate(${boxAt.x}px, ${boxAt.y}px)`,
            }}
            onKeyDown={onBoxKey}
            onPointerDown={(e) => onOverlayDown(e, { kind: 'box', handle: 'move', last: stagePoint(e) })}
            onPointerMove={onOverlayMove}
            onPointerUp={onOverlayUp}
            onPointerCancel={onOverlayUp}
          >
            {box.kind === 'crop' &&
              HANDLES.map((handle) => (
                <span
                  key={handle}
                  className="viewer-handle"
                  data-handle={handle}
                  onPointerDown={(e) => onOverlayDown(e, { kind: 'box', handle, last: stagePoint(e) })}
                  onPointerMove={onOverlayMove}
                  onPointerUp={onOverlayUp}
                  onPointerCancel={onOverlayUp}
                />
              ))}
          </div>
        )}
        {draft && draftAt && (
          <div className="viewer-draft" style={{ transform: `translate(${draftAt.x}px, ${draftAt.y}px)` }}>
            <button
              type="button"
              className="viewer-grip"
              aria-label="Move the text. Drag it, or use the arrow keys."
              onKeyDown={onDraftKey}
              onPointerDown={(e) => onOverlayDown(e, { kind: 'draft', last: stagePoint(e) })}
              onPointerMove={onOverlayMove}
              onPointerUp={onOverlayUp}
              onPointerCancel={onOverlayUp}
            >
              <MoreVert aria-hidden="true" />
            </button>
            <input
              ref={inputRef}
              className="viewer-draft-input"
              aria-label="Text to add. Enter keeps it, Escape drops it, Alt and an arrow key move it."
              value={draft.text}
              placeholder="Text"
              autoComplete="off"
              spellCheck={false}
              onChange={(e) => setDraft((d) => d && { ...d, text: e.target.value })}
              onKeyDown={onDraftKey}
              onPointerDown={(e) => e.stopPropagation()}
              style={{
                font: textFont(inputFont, family.current),
                lineHeight: TEXT_LINE,
                color: draftInk,
                caretColor: draftInk,
                width: `${draftWidth + inputFont}px`,
                height: `${inputFont * TEXT_LINE}px`,
              }}
            />
          </div>
        )}
        {/* Silent: the viewer's own live region says it is opening, and has nothing left to say once it has. */}
        {!base && !failed && <Spinner shade="subtle" label={OPENING} aria-hidden />}
        {failed && (
          <Text as="p" type="supporting" className="viewer-failed">
            {CANNOT_SHOW}
          </Text>
        )}
      </div>
      {base?.notice && (
        <Text as="p" type="supporting" className="viewer-note">
          {base.notice}
        </Text>
      )}
      <ViewerMessage said={message} />
      <div className="viewer-foot">
        {annotating && asking ? (
          // The question stands in the whole foot's place, zoom included, so on a phone it and its answers fit in the
          // foot's height: the question on one line, its two answers together on the next.
          // biome-ignore lint/a11y/useSemanticElements: a fieldset draws a frame; this is a question and its two answers.
          <div className="viewer-ask" role="group" aria-label="Discard your marks?">
            <Text type="supporting" className="viewer-question">
              Discard your marks?
            </Text>
            <div className="viewer-actions">
              <Button ref={keepRef} variant="ghost" label="Keep editing" onClick={keepEditing} />
              <Button variant="destructive" label="Discard" onClick={onClose} />
            </div>
          </div>
        ) : (
          <>
            <ZoomControls
              label={zoomLabel(view)}
              fitted={fitted}
              canZoomIn={view.scale < MAX_SCALE}
              canZoomOut={!fitted}
              canToggle={!fits}
              onZoomIn={() => zoomBy(ZOOM_STEP)}
              onZoomOut={() => zoomBy(1 / ZOOM_STEP)}
              onToggle={toggleFit}
            />
            {annotating && (
              <div className="viewer-actions">
                <Button variant="ghost" label="Cancel" isDisabled={saving} onClick={requestClose} />
                <Button variant="primary" label="Done" isLoading={saving} onClick={() => void save()} />
              </div>
            )}
          </>
        )}
      </div>
      <p className="sr-only" role="status" aria-live="polite">
        {failed ? CANNOT_SHOW : base ? said : OPENING}
      </p>
      <p id={hintId} className="sr-only">
        {annotating ? KEYS_VIEW + KEYS_ANNOTATE : KEYS_VIEW}
      </p>
    </div>
  );
}

/**
 * The line under the image after a Done that sent nothing. A refusal or a failure is an alert, in the error colour;
 * the wider black-outs are a notice in the body colour, read out by the viewer's polite live region, since nothing
 * went wrong and the owner has only to look and choose Done again.
 */
export function ViewerMessage({ said }: { said: Said | undefined }): ReactNode {
  if (!said) return null;
  if (said.tone === 'notice') return <p className="viewer-notice">{said.text}</p>;
  return (
    <p className="viewer-error" role="alert">
      {said.text}
    </p>
  );
}

/** A colour or a size chosen for the tool in hand; the other tools keep theirs. */
function pickFor<T>(tool: ToolId, now: { highlight: T; text: T }, value: T): { highlight: T; text: T } {
  return tool === 'text' ? { ...now, text: value } : { ...now, highlight: value };
}

/** Whether a picked-up text has been dragged far enough to count as moved, not pressed. */
function movedFar(g: { index: number; to: Point }, ops: Op[], scale: number): boolean {
  const op = ops[g.index];
  if (op?.kind !== 'text') return false;
  return Math.hypot(g.to.x - op.x, g.to.y - op.y) * scale > DRAG_SLOP;
}

/**
 * The image viewer: a dialog with the image fitted to it, that zooms and pans. A press outside it, Escape and the X
 * close it, and focus goes back to what opened it. With `onSave` (an image still in the composer) it can mark the
 * image up, and Done hands back the flattened result. It is closed while `image` is undefined; its contents mount
 * when it opens, so each opening starts fitted, with no marks.
 */
export function ImageViewer({
  image,
  onClose,
  onSave,
  room,
}: {
  image: Picture | undefined;
  onClose: () => void;
  onSave?: (edited: Picture) => void;
  room?: number;
}): ReactNode {
  const closeRef = useRef<(() => void) | undefined>(undefined);
  const onOpenChange = (isOpen: boolean) => {
    if (!isOpen) (closeRef.current ?? onClose)();
  };
  return (
    <Dialog
      className="image-viewer"
      isOpen={image !== undefined}
      onOpenChange={onOpenChange}
      purpose="info"
      width={VIEWER_WIDTH}
      maxHeight={VIEWER_MAX_HEIGHT}
    >
      <DialogHeader title={<span className="viewer-title">{image?.name}</span>} onOpenChange={onOpenChange} />
      {image && <ViewerPanel image={image} onClose={onClose} onSave={onSave} room={room} closeRef={closeRef} />}
    </Dialog>
  );
}

/** As wide as a large image needs; Astryx keeps the dialog inside a narrow window with its own gutters. */
const VIEWER_WIDTH = 1200;
/**
 * Nearly the whole window: the image is what the dialog is for. A phone's status bar and home indicator are taken off
 * it, and .image-viewer (app.css) centres the dialog in what is left.
 */
const VIEWER_MAX_HEIGHT = 'calc(100dvh - env(safe-area-inset-top) - env(safe-area-inset-bottom) - var(--spacing-8))';
