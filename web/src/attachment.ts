import { MAX_FRAME_BYTES } from '../../src/desktop/protocol/version';
import { JPEG_BLOCK, type Size } from './annotate';

/**
 * An image in the composer. Only `data` is sent: the engine takes images as bare base64. The name and type stay in
 * the page, for the thumbnail's buttons, the viewer's title and the choice of how an edited image is saved.
 */
export interface Attachment {
  /** Stable while the image is in the box, also when an edit replaces its bytes, so its thumbnail keeps the focus. */
  id: string;
  name: string;
  mime: string;
  /** The file's bytes as base64, with no `data:` prefix. */
  data: string;
  /** Marked up in the viewer: the thumbnail says so. */
  edited?: boolean;
}

/** What the viewer shows and hands back: an attachment without its place in the composer. */
export type Picture = Omit<Attachment, 'id'>;

/** How each type's base64 starts: the same magic bytes a decoder checks, three bytes to four characters. */
const SIGNATURES: [prefix: string, mime: string][] = [
  ['iVBORw0KGgo', 'image/png'],
  ['/9j/', 'image/jpeg'],
  ['R0lGOD', 'image/gif'],
  ['UklGR', 'image/webp'],
];

/**
 * An image's type, read from its first bytes. The composer keeps images as bare base64 (a draft handed over from
 * home has no file beside it), so the bytes are the one thing always there. Anything unrecognised is `image/*`,
 * which leaves the browser to work it out, as the composer always has.
 */
export function sniffMime(base64: string): string {
  return SIGNATURES.find(([prefix]) => base64.startsWith(prefix))?.[1] ?? 'image/*';
}

/** The address an `<img>` shows it from. The page's policy allows `data:` for images and for nothing else. */
export function dataUrl(image: Pick<Attachment, 'mime' | 'data'>): string {
  return `data:${image.mime};base64,${image.data}`;
}

let made = 0;

/**
 * An attachment for an image's base64: named after its file, or by its place when it came without one. Its type is
 * read from its bytes; `type` (what the browser said of the file) stands in for a type the bytes do not show, such as
 * an SVG, which is text.
 */
export function attachmentFrom(data: string, index: number, name?: string, type?: string): Attachment {
  made += 1;
  const sniffed = sniffMime(data);
  const mime = sniffed === 'image/*' && type?.startsWith('image/') ? type : sniffed;
  return { id: `image-${made}`, name: name || `Image ${index + 1}`, mime, data };
}

/** Base64 as bytes. */
export function base64Bytes(base64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** Bytes as base64, a chunk at a time: one call with a whole image's bytes as arguments overflows the stack. */
export function bytesBase64(bytes: Uint8Array): string {
  const CHUNK = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += CHUNK) binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  return btoa(binary);
}

const EXTENSION: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg' };
const EDITED = '-edited';

/**
 * The name an edited image takes: the old name, `-edited`, and the extension of what it was saved as. An image that
 * is edited again keeps its one suffix.
 */
export function editedName(name: string, mime: string): string {
  // An extension starts with a letter; the dots of a time ("Screenshot at 10.02.11") are part of the name.
  const stem = name.replace(/(?<=.)\.[a-z][a-z0-9]{0,4}$/i, '');
  const base = stem.endsWith(EDITED) ? stem : `${stem}${EDITED}`;
  return `${base}.${EXTENSION[mime] ?? 'png'}`;
}

/**
 * The longest side the viewer works at. A canvas this size is within every browser's limit (iOS Safari stops at
 * 16.7 million pixels, which is 4096 squared) and is redrawn fast enough to follow a finger.
 */
export const MAX_WORKING_EDGE = 4096;

/** The size the viewer draws and saves an image at: its own, or scaled down once so its long edge is the cap. */
export function workingSize(natural: Size, cap = MAX_WORKING_EDGE): Size & { scaled: boolean } {
  const long = Math.max(natural.width, natural.height);
  if (long <= cap) return { width: natural.width, height: natural.height, scaled: false };
  const ratio = cap / long;
  return {
    width: Math.max(1, Math.round(natural.width * ratio)),
    height: Math.max(1, Math.round(natural.height * ratio)),
    scaled: true,
  };
}

/** What the viewer says when it had to scale an image down to work on it; nothing when it did not. */
export function scaledNotice(natural: Size, working: Size & { scaled: boolean }): string | undefined {
  if (!working.scaled) return undefined;
  return `This image is ${natural.width} × ${natural.height} px. It is shown and saved at ${working.width} × ${working.height} px.`;
}

/** How many base64 characters `bytes` bytes become. */
export function base64Length(bytes: number): number {
  return 4 * Math.ceil(bytes / 3);
}

/**
 * Kept free in a message's frame for everything that is not an image: the words typed, the conversation's id and the
 * frame's own JSON. A message longer than this with a full set of images is refused by the engine, as it is today.
 */
const FRAME_RESERVE_BYTES = 64 * 1024;

/**
 * How many base64 characters one image may be, beside the `others` already attached. The composer's only size limit
 * is the protocol's: a message and its images travel in one frame of at most MAX_FRAME_BYTES, and the engine refuses
 * a larger one. Each image also costs its quotes and a comma in the frame.
 */
export function imageRoom(others: string[]): number {
  const taken = others.reduce((sum, image) => sum + image.length + 3, 0);
  return Math.max(0, MAX_FRAME_BYTES - FRAME_RESERVE_BYTES - taken - 3);
}

/** One way of encoding the edited image. */
export interface Encoding {
  mime: 'image/png' | 'image/jpeg';
  /** A JPEG's quality, 0 to 1. */
  quality?: number;
}

/**
 * Every encoding an edited image may be tried in, in order. PNG first: it is exact, so text and the edges of marks
 * stay sharp. Then JPEG at high quality, and two steps lower before giving up: a photo encoded again at high quality
 * is often larger than the file it came from, and one that could be sent unedited must not be refused for one mark.
 */
export const EXPORT_ATTEMPTS: Encoding[] = [
  { mime: 'image/png' },
  { mime: 'image/jpeg', quality: 0.92 },
  { mime: 'image/jpeg', quality: 0.82 },
  { mime: 'image/jpeg', quality: 0.72 },
];

/**
 * The encodings an edited image is tried in, by what it came as. A PNG (a screenshot, a diagram) is tried as a PNG
 * first and becomes a JPEG only when the PNG does not fit. Every other source is taken for a photo, whatever its type
 * (JPEG, WebP, GIF, HEIC, or one the page cannot name), and is saved as a JPEG: as a PNG it would be several times its
 * size, and too large to send.
 */
export function exportAttempts(sourceMime: string): Encoding[] {
  return sourceMime === 'image/png' ? EXPORT_ATTEMPTS : EXPORT_ATTEMPTS.filter((a) => a.mime === 'image/jpeg');
}

/**
 * How the marks are drawn for an encoding. A JPEG is coded in 16-pixel blocks, so its blacked-out areas grow to the
 * block lines (annotate.ts, blockRect), and it has no see-through pixels, so white paper goes under the image where
 * the encoder would put black. A PNG is exact and needs neither.
 */
export function drawingFor(encoding: Pick<Encoding, 'mime'>): { block: number; paper?: string } {
  return encoding.mime === 'image/jpeg' ? { block: JPEG_BLOCK, paper: '#ffffff' } : { block: 1 };
}

/**
 * The block the screen draws an image's blacked-out areas on: that of the first encoding it will be tried in, so
 * what is sent is what was shown. Only a drawing too large for a PNG needs a coarser block, and Done shows it on the
 * screen before it saves it (imageedit.ts, exportEdit's `widened`).
 */
export function redactionBlock(sourceMime: string): number {
  return drawingFor(exportAttempts(sourceMime)[0]).block;
}

export const TOO_LARGE_AFTER_EDIT = 'That image is too large to attach after editing. Crop it or attach a smaller one.';

/**
 * How to save an edited image so it fits in `room` base64 characters, or undefined when no way does (see
 * exportAttempts for the order). `sizeOf` encodes on demand and says how many bytes came out; it is asked for an
 * encoding only once the ones before it were turned down, since encoding a large image is slow.
 */
export async function pickExport(
  sourceMime: string,
  room: number,
  sizeOf: (encoding: Encoding) => number | Promise<number>,
): Promise<Encoding | undefined> {
  for (const encoding of exportAttempts(sourceMime)) {
    if (base64Length(await sizeOf(encoding)) <= room) return encoding;
  }
  return undefined;
}
