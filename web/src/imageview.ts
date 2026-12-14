import type { Point, Rect, Size } from './annotate';

/**
 * How an image sits in the viewer's stage: the zoom, and where the top left of what shows is drawn, in stage pixels.
 * A point of the image lands at `(p - crop corner) * scale + (x, y)`. Pure geometry, so the tests check it without a
 * browser and the viewer only feeds it pointer positions.
 */
export interface View {
  scale: number;
  x: number;
  y: number;
}

/** Past eight times, single pixels fill the window and there is nothing more to see. */
export const MAX_SCALE = 8;

/** One press of a zoom button, or one notch of the keyboard's plus and minus. */
export const ZOOM_STEP = 1.25;

/** The scale at which `content` fits the stage whole. Never above 1: a small image is not blown up to fill it. */
function fitScale(content: Size, stage: Size): number {
  if (content.width <= 0 || content.height <= 0 || stage.width <= 0 || stage.height <= 0) return 1;
  return Math.min(stage.width / content.width, stage.height / content.height, 1);
}

/** Where one axis sits: centred when it fits in the stage, else held so no edge comes inside the stage. */
function settle(offset: number, drawn: number, room: number): number {
  if (drawn <= room) return (room - drawn) / 2;
  return Math.min(0, Math.max(room - drawn, offset));
}

/**
 * The view kept legal: no further out than the fit, no further in than MAX_SCALE, centred in any direction the image
 * fits in, and otherwise panned no further than its own edge.
 */
export function clampView(view: View, content: Size, stage: Size): View {
  const scale = Math.min(Math.max(view.scale, fitScale(content, stage)), MAX_SCALE);
  if (stage.width <= 0 || stage.height <= 0) return { scale, x: 0, y: 0 };
  return {
    scale,
    x: settle(view.x, content.width * scale, stage.width),
    y: settle(view.y, content.height * scale, stage.height),
  };
}

/** The image whole and centred in the stage. */
export function fitView(content: Size, stage: Size): View {
  return clampView({ scale: fitScale(content, stage), x: 0, y: 0 }, content, stage);
}

/** Whether the view is the fitted one, so the toggle offers actual size instead of the fit. */
export function isFitted(view: View, content: Size, stage: Size): boolean {
  return Math.abs(view.scale - fitScale(content, stage)) < 1e-6;
}

/**
 * The view after the stage changed size (a resized window, a phone's keyboard, a note appearing under the image): an
 * image that was fitted stays fitted, and a zoomed one keeps its zoom and moves only as far as the new edges ask.
 */
export function resizeView(view: View, content: Size, before: Size, after: Size): View {
  return isFitted(view, content, before) ? fitView(content, after) : clampView(view, content, after);
}

/** Zoomed by `factor`, keeping the image point under the stage point `at` where it is (the pointer, a pinch). */
export function zoomAt(view: View, factor: number, at: Point, content: Size, stage: Size): View {
  const scale = Math.min(Math.max(view.scale * factor, fitScale(content, stage)), MAX_SCALE);
  const ratio = scale / view.scale;
  return clampView({ scale, x: at.x - (at.x - view.x) * ratio, y: at.y - (at.y - view.y) * ratio }, content, stage);
}

/** One image pixel to one CSS pixel, about the middle of the stage. */
export function actualSize(view: View, content: Size, stage: Size): View {
  return zoomAt(view, 1 / view.scale, { x: stage.width / 2, y: stage.height / 2 }, content, stage);
}

/** Moved by (dx, dy) stage pixels, as far as the image's edges allow. */
export function panBy(view: View, dx: number, dy: number, content: Size, stage: Size): View {
  return clampView({ ...view, x: view.x + dx, y: view.y + dy }, content, stage);
}

const between = (a: Point, b: Point): Point => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
const apart = (a: Point, b: Point): number => Math.hypot(a.x - b.x, a.y - b.y);

/**
 * Two fingers moved from `before` to `after`: the image scales by how far they spread, about the point between them,
 * and follows that point as it moves.
 */
export function pinch(view: View, before: [Point, Point], after: [Point, Point], content: Size, stage: Size): View {
  const from = between(...before);
  const to = between(...after);
  const spread = apart(...before) > 0 ? apart(...after) / apart(...before) : 1;
  const moved = { ...view, x: view.x + to.x - from.x, y: view.y + to.y - from.y };
  return zoomAt(moved, spread, to, content, stage);
}

/** The image pixel under a stage point. `crop` is what shows of the image: its corner is where the view starts. */
export function toImage(view: View, crop: Rect, p: Point): Point {
  return { x: (p.x - view.x) / view.scale + crop.x, y: (p.y - view.y) / view.scale + crop.y };
}

/** The stage point an image pixel is drawn at. */
export function toScreen(view: View, crop: Rect, p: Point): Point {
  return { x: (p.x - crop.x) * view.scale + view.x, y: (p.y - crop.y) * view.scale + view.y };
}

/** The zoom as the viewer shows it: "63%". */
export function zoomLabel(view: View): string {
  return `${Math.round(view.scale * 100)}%`;
}
