/**
 * The whole vocabulary between the Mockups pane and the frame shell (web/src/mockup/shell.ts), and the checks both
 * sides make. Everything the frame sends is data the model wrote: a mockup's own script can post these same messages,
 * so a message can describe a point, an outline or a picture, and nothing here can pick, keep or write. Each reader
 * is strict: an exact set of fields, each of its type and under its cap, or undefined.
 */

/** The frame page's path; src/web/static.ts names it too (test/web-mockup-shell.test.ts holds the two equal). */
export const MOCKUP_FRAME_PATH = '/mockup-frame.html';

/** What the pane sends the shell. */
export type ToShell =
  | { type: 'show'; html: string; width: number }
  | { type: 'point'; on: boolean }
  | { type: 'outline'; id: string }
  | { type: 'picture'; id: string; maxSide: number; maxHeight: number; maxChars: number };

/** What the shell sends the pane. */
export type FromShell =
  | { type: 'ready' }
  | { type: 'shown'; height: number }
  | { type: 'pointed'; tag: string; text: string; path: string }
  | { type: 'outline'; id: string; text: string }
  | { type: 'picture'; id: string; png?: string; width?: number; height?: number; error?: string };

/**
 * The longest each string may be, in UTF-16 code units. `html` is the store's 256 KiB per version: a version's JSON
 * is at least as many bytes as its HTML has code units, so every stored version fits. `png` is a base64 PNG whose
 * longer side is at most 1024 px.
 */
export const SHELL_CAPS = {
  tag: 16,
  text: 60,
  path: 120,
  outline: 4000,
  png: 700_000,
  error: 300,
  id: 64,
  html: 256 * 1024,
} as const;

/** The widest page and the largest picture bound the shell accepts, in CSS pixels or characters. */
const MAX_WIDTH = 4096;
const MAX_BOUND = 1_000_000;

type Fields = Record<string, unknown>;

/** `data` as a plain object with exactly the `required` keys and any of the `optional` ones, or undefined. */
function exactly(data: unknown, required: string[], optional: string[] = []): Fields | undefined {
  if (typeof data !== 'object' || data === null) return undefined;
  const proto = Object.getPrototypeOf(data);
  if (proto !== Object.prototype && proto !== null) return undefined;
  const keys = Object.keys(data);
  if (!required.every((k) => keys.includes(k))) return undefined;
  if (!keys.every((k) => required.includes(k) || optional.includes(k))) return undefined;
  return data as Fields;
}

const isText = (v: unknown, cap: number, min = 0): v is string =>
  typeof v === 'string' && v.length >= min && v.length <= cap;
const isId = (v: unknown): v is string => isText(v, SHELL_CAPS.id, 1);
const isSize = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= MAX_BOUND;
const isCount = (v: unknown, max: number): v is number =>
  Number.isInteger(v) && (v as number) >= 1 && (v as number) <= max;
const isOptional = <T>(v: unknown, check: (v: unknown) => v is T) => v === undefined || check(v);

/** A message from the shell, read strictly; undefined when it is anything else. */
export function readFromShell(data: unknown): FromShell | undefined {
  const type = (data as Fields | null)?.type;
  if (type === 'ready') return exactly(data, ['type']) && { type };
  if (type === 'shown') {
    const m = exactly(data, ['type', 'height']);
    return m && isSize(m.height) ? { type, height: m.height } : undefined;
  }
  if (type === 'pointed') {
    const m = exactly(data, ['type', 'tag', 'text', 'path']);
    if (!m || !isText(m.tag, SHELL_CAPS.tag) || !isText(m.text, SHELL_CAPS.text) || !isText(m.path, SHELL_CAPS.path))
      return undefined;
    return { type, tag: m.tag, text: m.text, path: m.path };
  }
  if (type === 'outline') {
    const m = exactly(data, ['type', 'id', 'text']);
    return m && isId(m.id) && isText(m.text, SHELL_CAPS.outline) ? { type, id: m.id, text: m.text } : undefined;
  }
  if (type === 'picture') return readPicture(data);
  return undefined;
}

function readPicture(data: unknown): FromShell | undefined {
  const m = exactly(data, ['type', 'id'], ['png', 'width', 'height', 'error']);
  if (!m || !isId(m.id)) return undefined;
  const isPng = (v: unknown): v is string => isText(v, SHELL_CAPS.png);
  const isError = (v: unknown): v is string => isText(v, SHELL_CAPS.error);
  const isPixels = (v: unknown): v is number => Number.isInteger(v) && isSize(v);
  if (!isOptional(m.png, isPng) || !isOptional(m.error, isError)) return undefined;
  if (!isOptional(m.width, isPixels) || !isOptional(m.height, isPixels)) return undefined;
  const picture: FromShell = { type: 'picture', id: m.id };
  for (const key of ['png', 'width', 'height', 'error'] as const)
    if (m[key] !== undefined) Object.assign(picture, { [key]: m[key] });
  return picture;
}

/** A message from the pane, read as strictly by the shell; undefined when it is anything else. */
export function readToShell(data: unknown): ToShell | undefined {
  const type = (data as Fields | null)?.type;
  if (type === 'show') {
    const m = exactly(data, ['type', 'html', 'width']);
    return m && isText(m.html, SHELL_CAPS.html) && isCount(m.width, MAX_WIDTH)
      ? { type, html: m.html, width: m.width }
      : undefined;
  }
  if (type === 'point') {
    const m = exactly(data, ['type', 'on']);
    return m && typeof m.on === 'boolean' ? { type, on: m.on } : undefined;
  }
  if (type === 'outline') {
    const m = exactly(data, ['type', 'id']);
    return m && isId(m.id) ? { type, id: m.id } : undefined;
  }
  if (type === 'picture') {
    const m = exactly(data, ['type', 'id', 'maxSide', 'maxHeight', 'maxChars']);
    if (!m || !isId(m.id) || !isCount(m.maxSide, MAX_BOUND) || !isCount(m.maxHeight, MAX_BOUND)) return undefined;
    if (!isCount(m.maxChars, MAX_BOUND)) return undefined;
    return { type, id: m.id, maxSide: m.maxSide, maxHeight: m.maxHeight, maxChars: m.maxChars };
  }
  return undefined;
}

/**
 * A message the pane may act on: sent by exactly `frame`'s window (not another frame, not the page), schema-valid,
 * and `pointed` only while the owner has Point on, so a mockup's script can't invent a point the owner never made.
 */
export function acceptFromFrame(
  e: { data: unknown; source: unknown },
  frame: Window | null,
  pointing: boolean,
): FromShell | undefined {
  if (!frame || e.source !== frame) return undefined;
  const message = readFromShell(e.data);
  if (message?.type === 'pointed' && !pointing) return undefined;
  return message;
}

/**
 * Reads one frame's messages for the pane, with the Point gate inside it: a point is taken only while Point is on, and
 * taking one closes the gate at once, before the page draws again, so a mockup script that posts points in a loop
 * gets one through per press of Point, not one per message. `setPointing` follows the owner's switch.
 */
export function frameReader(frame: () => Window | null): {
  setPointing(on: boolean): void;
  read(e: { data: unknown; source: unknown }): FromShell | undefined;
} {
  let pointing = false;
  return {
    setPointing(on) {
      pointing = on;
    },
    read(e) {
      const message = acceptFromFrame(e, frame(), pointing);
      if (message?.type === 'pointed') pointing = false;
      return message;
    },
  };
}
