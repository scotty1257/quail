import { type Pinch, type Pixel, panBy, pinchView, type Size, type View, zoomAbout } from './map';

/**
 * What a drawing that pans and zooms (the map, and a graph: graph.ts) does with a pointer, the wheel, two fingers and
 * the keys, apart from the drawing so a test can drive it without a browser. usegestures.ts turns each DOM event into
 * an Input, hands it to the drawing's step with the view as drawn, and keeps the state it gets back; `handled` says
 * whether the event was the drawing's (so the page must not also scroll or zoom) and `blur` that the drawing gives up
 * the keyboard.
 */

/** How far one press of an arrow key moves the drawing, in pixels. */
export const PAN_STEP = 64;
/** A drag starts after the pointer has moved this far, so a click on a marker is still a click. */
export const DRAG_SLOP = 4;

/** A mouse or pen held down on the drawing: where it went down, the view then, and whether it has begun to drag. */
interface Drag<V> {
  pointer: number;
  x: number;
  y: number;
  view: V;
  moving: boolean;
}

export interface Gestures<V = View> {
  /** The view the owner moved to; undefined while the drawing is as it was fitted, so a resize refits it. */
  moved?: V;
  drag?: Drag<V>;
  /** Two fingers on the drawing: where they started and the view then. */
  pinch?: { from: Pinch; view: V };
  /** A drag has just ended, so the click the browser sends after it is not a pick. */
  dragged: boolean;
  /** The marker a click picked, by its legend key: it stays lit with its legend row until clicked again. */
  pinned?: string;
}

export type Input =
  | { kind: 'down'; pointer: number; touch: boolean; button: number; x: number; y: number }
  | { kind: 'move'; pointer: number; x: number; y: number; buttons: number }
  | { kind: 'up' }
  | { kind: 'click'; marker?: string }
  | { kind: 'wheel'; zoomKey: boolean; deltaY: number; at: Pixel }
  | { kind: 'fingers'; pinch?: Pinch }
  | { kind: 'fingers-move'; pinch?: Pinch }
  | { kind: 'fingers-up' }
  | { kind: 'key'; key: string; modified: boolean }
  | { kind: 'zoom'; levels: number }
  | { kind: 'reset' };

/** The drawing as it is when an input arrives. */
export interface Frame<V = View> {
  view: V;
  size: Size;
}

export interface Outcome<V = View> {
  state: Gestures<V>;
  /** The input was the drawing's: the page must not also act on it (scroll, zoom the page, move the caret). */
  handled: boolean;
  /** The drawing hands the keyboard back to the page (Escape). */
  blur?: boolean;
}

/**
 * How one kind of drawing moves: each gives the view after the move, or undefined for one it can't show, and the
 * drawing then stays as it is.
 */
export interface Moves<V> {
  /** The drawing follows a pointer by so many pixels. */
  pan(view: V, dx: number, dy: number, size: Size): V | undefined;
  /** So many levels in, each twice as near, with what is under `at` staying there. */
  zoom(view: V, levels: number, at: Pixel, size: Size): V | undefined;
  /** As the buttons and the keys zoom: so many levels in about the centre. */
  press(view: V, levels: number, size: Size): V | undefined;
  pinch(view: V, from: Pinch, to: Pinch, size: Size): V | undefined;
}

export const START: Gestures<never> = { dragged: false };

/**
 * Stops the page acting on a native wheel or touch event the drawing handled. A browser refuses preventDefault on an
 * event it has already begun to scroll with (`cancelable` is then false) and says so in the console, so that one is
 * left alone.
 */
export function claim(event: { cancelable: boolean; preventDefault(): void }, out: Pick<Outcome, 'handled'>): void {
  if (out.handled && event.cancelable) event.preventDefault();
}

/** Whether the owner can go back to the fitted view: only once they have moved it. */
export const canReset = <V>(state: Gestures<V>) => state.moved !== undefined;

const ARROWS: Record<string, [number, number]> = {
  ArrowLeft: [PAN_STEP, 0],
  ArrowRight: [-PAN_STEP, 0],
  ArrowUp: [0, PAN_STEP],
  ArrowDown: [0, -PAN_STEP],
};

const mine = <V>(state: Gestures<V>): Outcome<V> => ({ state, handled: true });
const notMine = <V>(state: Gestures<V>): Outcome<V> => ({ state, handled: false });

/** What takes a drawing that moves as `moves` says from one state to the next: given an input, and the drawing now. */
export function stepper<V>(moves: Moves<V>) {
  const moved = (state: Gestures<V>, to: V | undefined) => mine(to ? { ...state, moved: to } : state);

  /** A key: arrows pan, plus and minus zoom, 0 resets, Escape leaves the drawing. With a modifier it is the browser's. */
  function onKey(state: Gestures<V>, key: string, modified: boolean, frame: Frame<V>): Outcome<V> {
    if (modified) return notMine(state);
    const pan = ARROWS[key];
    if (pan) return moved(state, moves.pan(frame.view, pan[0], pan[1], frame.size));
    if (key === '+' || key === '=') return moved(state, moves.press(frame.view, 1, frame.size));
    if (key === '-' || key === '_') return moved(state, moves.press(frame.view, -1, frame.size));
    if (key === '0') return mine({ ...state, moved: undefined });
    if (key === 'Escape') return { state, handled: true, blur: true };
    return notMine(state);
  }

  /** A mouse or pen moving: nothing until it passes DRAG_SLOP, then the drawing follows it. */
  function onMove(state: Gestures<V>, input: Extract<Input, { kind: 'move' }>, frame: Frame<V>): Outcome<V> {
    const held = state.drag;
    if (!held || held.pointer !== input.pointer) return notMine(state);
    // The button came up where the drawing could not hear it (over another window, or before a capture began): the
    // drag is over, or it would stick to the pointer.
    if ((input.buttons & 1) === 0) return notMine({ ...state, drag: undefined, dragged: held.moving });
    const [dx, dy] = [input.x - held.x, input.y - held.y];
    if (!held.moving && Math.hypot(dx, dy) < DRAG_SLOP) return notMine(state);
    return moved({ ...state, drag: { ...held, moving: true } }, moves.pan(held.view, dx, dy, frame.size));
  }

  return (state: Gestures<V>, input: Input, frame: Frame<V>): Outcome<V> => {
    switch (input.kind) {
      case 'down':
        // Touch is the page's: one finger scrolls it, and two are 'fingers'.
        if (input.touch || input.button !== 0) return notMine(state);
        return notMine({
          ...state,
          drag: { pointer: input.pointer, x: input.x, y: input.y, view: frame.view, moving: false },
          dragged: false,
        });
      case 'move':
        return onMove(state, input, frame);
      case 'up':
        return notMine({ ...state, drag: undefined, dragged: state.drag?.moving ?? false });
      case 'click': {
        // The click a drag ends with picks nothing, and the next one is a click again.
        if (state.dragged) return notMine({ ...state, dragged: false });
        if (input.marker === undefined) return notMine(state);
        return mine({ ...state, pinned: state.pinned === input.marker ? undefined : input.marker });
      }
      case 'wheel': {
        // A plain wheel scrolls the page, as it should over anything in a transcript; Ctrl or ⌘ (and a trackpad's
        // pinch, which the browser sends as Ctrl and the wheel) zooms the drawing.
        if (!input.zoomKey) return notMine(state);
        const levels = Math.max(-0.5, Math.min(0.5, -input.deltaY * 0.01));
        return moved(state, moves.zoom(frame.view, levels, input.at, frame.size));
      }
      case 'fingers':
        if (!input.pinch) return notMine({ ...state, pinch: undefined });
        return mine({ ...state, pinch: { from: input.pinch, view: frame.view } });
      case 'fingers-move':
        if (!state.pinch || !input.pinch) return notMine(state);
        return moved(state, moves.pinch(state.pinch.view, state.pinch.from, input.pinch, frame.size));
      case 'fingers-up':
        return notMine({ ...state, pinch: undefined });
      case 'key':
        return onKey(state, input.key, input.modified, frame);
      case 'zoom':
        return moved(state, moves.press(frame.view, input.levels, frame.size));
      case 'reset':
        return mine({ ...state, moved: undefined });
    }
  };
}

/** The map: its zoom has levels of its own, which the buttons and the keys land on. */
const MAP_MOVES: Moves<View> = {
  pan: panBy,
  zoom: (view, levels, at, size) => zoomAbout(view, view.zoom + levels, at, size),
  press: (view, levels, size) =>
    zoomAbout(view, Math.round(view.zoom + levels), { x: size.width / 2, y: size.height / 2 }, size),
  pinch: pinchView,
};

/** The state of the map after one input, given the drawing as it is now. */
export const step = stepper(MAP_MOVES);
