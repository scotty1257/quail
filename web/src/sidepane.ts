/**
 * The width of the column beside the transcript (the 3D viewer, the changes and the terminal), set by dragging the
 * handle between them. Pure maths and the stored choice, so a test can call it directly; the handle and the row are
 * in views/SideRow.tsx.
 */

/** The narrowest the side column goes: room for the viewer's bars and an 80-ish column terminal's left half. */
export const SIDE_MIN = 320;

/** The narrowest the transcript goes beside the column: the width the conversation's column was given to wrap at. */
export const TRANSCRIPT_MIN = 448;

/** One arrow press moves the handle this far; with Shift, SIDE_STEP_BIG. */
export const SIDE_STEP = 16;
export const SIDE_STEP_BIG = 64;

/** The width before the row is measured (a server render, the first frame) when nothing was chosen. */
export const SIDE_DEFAULT = 480;

/** The localStorage key for the chosen width, in CSS pixels. */
export const SIDE_WIDTH_KEY = 'quail.sideWidth';

/** Where the side column is, for a row of a given width. */
export interface SideLayout {
  /**
   * The row is too narrow for both minimums side by side: the panes go under the transcript, the two share the
   * height, and there is no handle.
   */
  stacked: boolean;
  /** The column's width, within [min, max]. */
  width: number;
  min: number;
  max: number;
}

/**
 * The side column's width for a row `row` pixels wide (0 when not yet measured), given the owner's choice. With no
 * choice the row is shared evenly, as it was before the handle; any width is clamped so the column keeps SIDE_MIN
 * and the transcript TRANSCRIPT_MIN. The choice itself is kept as made, so widening the window again gives it back.
 */
export function sideLayout(row: number, chosen: number | undefined): SideLayout {
  if (row <= 0) {
    const width = Math.max(SIDE_MIN, Math.round(chosen ?? SIDE_DEFAULT));
    return { stacked: false, width, min: SIDE_MIN, max: width };
  }
  const max = Math.floor(row - TRANSCRIPT_MIN);
  if (max < SIDE_MIN) return { stacked: true, width: row, min: SIDE_MIN, max: SIDE_MIN };
  const wanted = chosen ?? row / 2;
  return { stacked: false, width: clamp(Math.round(wanted), SIDE_MIN, max), min: SIDE_MIN, max };
}

function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n));
}

/** The parts of a KeyboardEvent the handle reads. */
type Key = Pick<KeyboardEvent, 'key' | 'shiftKey'>;

/**
 * The column's width after a key on the handle, or undefined for a key the handle leaves alone. The keys move the
 * handle, and the column sits at the inline end: Left (Right in a right-to-left page) moves the handle towards the
 * transcript and widens the column; Home takes the handle all the way to the start (the widest column), End to the
 * end (the narrowest). Shift makes an arrow's step SIDE_STEP_BIG.
 */
export function sideKeyWidth(e: Key, layout: SideLayout, rtl = false): number | undefined {
  const step = e.shiftKey ? SIDE_STEP_BIG : SIDE_STEP;
  const towardStart = rtl ? 'ArrowRight' : 'ArrowLeft';
  const towardEnd = rtl ? 'ArrowLeft' : 'ArrowRight';
  if (e.key === towardStart) return clamp(layout.width + step, layout.min, layout.max);
  if (e.key === towardEnd) return clamp(layout.width - step, layout.min, layout.max);
  if (e.key === 'Home') return layout.max;
  if (e.key === 'End') return layout.min;
  return undefined;
}

/**
 * The column's width during a drag that started at `startX` with the column `startWidth` wide, now at `x`. The column
 * is at the inline end, so moving the pointer towards the start widens it. Clamped as sideLayout clamps.
 */
export function sideDragWidth(
  o: { startX: number; startWidth: number; x: number; rtl?: boolean },
  layout: SideLayout,
): number {
  const moved = o.x - o.startX;
  return clamp(Math.round(o.startWidth + (o.rtl ? moved : -moved)), layout.min, layout.max);
}

/** The remembered width, or undefined when none was stored or the stored value isn't a sane width. */
export function readSideWidth(storage: Pick<Storage, 'getItem'> | undefined): number | undefined {
  let raw: string | null | undefined;
  try {
    raw = storage?.getItem(SIDE_WIDTH_KEY);
  } catch {
    return undefined;
  }
  if (!raw || !/^\d+(?:\.\d+)?$/.test(raw.trim())) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) && n >= SIDE_MIN && n <= 10_000 ? Math.round(n) : undefined;
}

/** Remembers the width, or forgets it (undefined, the reset to sharing evenly). A blocked storage is ignored. */
export function writeSideWidth(storage: Pick<Storage, 'setItem' | 'removeItem'> | undefined, width?: number): void {
  try {
    if (width === undefined) storage?.removeItem(SIDE_WIDTH_KEY);
    else storage?.setItem(SIDE_WIDTH_KEY, String(Math.round(width)));
  } catch {
    // A full or blocked storage: the width lasts this visit only.
  }
}
