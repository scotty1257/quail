import { MAX_FRAME_BYTES } from '../../src/engine/protocol/version';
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
  /**
   * The picture `data` is a copy of, when it had to be made smaller to fit the message or converted to a type models
   * read (fitpictures.ts), and the `room` the copy was made for. A later fit starts from it again, and the viewer
   * opens it, so a crop keeps its detail. An edited picture never has the one from before the edit: that one has no
   * black-outs. `most` is the length of the longest copy made of it: that of a drawing is many times its file's.
   */
  whole?: { mime: string; file: Blob; room: number; most?: number };
}

/** What the viewer shows and hands back: an attachment without its place in the composer. */
export type Picture = Omit<Attachment, 'id' | 'whole'> & {
  /** The picture's own bytes, when `data` is a smaller copy of them. */
  file?: Blob;
};

/** An attachment as the viewer opens it: the whole picture, also when a smaller copy of it is what is sent. */
export function openedPicture(attachment: Attachment): Picture {
  const { id: _, whole, ...picture } = attachment;
  return whole ? { ...picture, mime: whole.mime, file: whole.file } : picture;
}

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

/**
 * Whether models read an image of this type. The engine refuses any other, so the page converts one as it is attached
 * (fitpictures.ts). By its bytes: a file's name and type can say PNG of a HEIC photo.
 */
export const modelsRead = (base64: string): boolean => sniffMime(base64) !== 'image/*';

/** Picture files a browser may give no type at all, by their extension. */
const UNTYPED_PICTURE = /\.(?:heic|heif|avif|tiff?|bmp|webp|svg)$/i;

/** Whether a file the owner picked, pasted or dropped is a picture, to attach or to say why not. */
export function isPicture(file: Pick<File, 'name' | 'type'>): boolean {
  return file.type.startsWith('image/') || (!file.type && UNTYPED_PICTURE.test(file.name));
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
  return `This image is ${natural.width} × ${natural.height} px. It is shown at ${working.width} × ${working.height} px and sent no larger.`;
}

/**
 * The most pixels a picture made smaller for the message keeps. Measured with llama.cpp 1.2.0: the vision input of
 * Ornith-1.5-35B (and of Qwen4) takes at most 2116 tokens of 32 × 32 px, 2.17 million pixels, and scales a larger
 * picture down itself: a 4032 × 3024 photo is read at 1696 × 1248. This is about twice that, so nothing the local
 * model could read is lost, the second scaling has pixels to work from, and a hosted model with a larger input gets
 * more.
 */
export const MAX_SENT_PIXELS = 2048 * 2048;

/** The size a picture is drawn at to make it smaller: its own, or its shape with MAX_SENT_PIXELS. */
export function sentSize(natural: Size, cap = MAX_SENT_PIXELS): Size {
  const ratio = Math.min(1, Math.sqrt(cap / (natural.width * natural.height)));
  return {
    width: Math.max(1, Math.round(natural.width * ratio)),
    height: Math.max(1, Math.round(natural.height * ratio)),
  };
}

export const VECTOR_MIME = 'image/svg+xml';

/** The least long edge a vector is drawn at: an icon's own 24 px would be a smudge to a model. */
const LEAST_VECTOR_EDGE = 1024;

/** The size an SVG is drawn at. It has no pixels, only a nominal size, so a small one is drawn larger. */
export function vectorSize(nominal: Size): Size {
  const ratio = Math.max(1, LEAST_VECTOR_EDGE / Math.max(nominal.width, nominal.height));
  return sentSize({ width: Math.round(nominal.width * ratio), height: Math.round(nominal.height * ratio) });
}

/** How many base64 characters `bytes` bytes become. */
export function base64Length(bytes: number): number {
  return 4 * Math.ceil(bytes / 3);
}

/**
 * Kept free in a message's frame for everything that is not an image: the words typed, the conversation's id and the
 * frame's own JSON. Words longer than this take their own room from the images' (messageRoom).
 */
const FRAME_RESERVE_BYTES = 64 * 1024;
/** What of a frame is neither words nor images: the ids and the JSON around them, with room to spare. */
const FRAME_ENVELOPE_BYTES = 4 * 1024;

/** What an image costs in a frame beside its base64: its quotes and a comma. */
const IMAGE_JSON_CHARS = 3;

/** How many characters of a frame images of these lengths take together. */
export function sharesLength(lengths: number[]): number {
  return lengths.reduce((sum, length) => sum + length + IMAGE_JSON_CHARS, 0);
}

/** How many characters of a frame these images take. */
export function imagesLength(images: string[]): number {
  return sharesLength(images.map((image) => image.length));
}

/**
 * How many characters a message's images may take together beside `words`. The composer's only size limit is the
 * protocol's: a message and its images travel in one frame of at most MAX_FRAME_BYTES, and the engine refuses a larger
 * one. Below zero when the words alone are too long for a frame.
 */
export function messageRoom(words = ''): number {
  const spoken = new TextEncoder().encode(JSON.stringify(words)).length + FRAME_ENVELOPE_BYTES;
  return MAX_FRAME_BYTES - Math.max(FRAME_RESERVE_BYTES, spoken);
}

/** How many base64 characters one image may be, beside the `others` already attached. */
export function imageRoom(others: string[]): number {
  return Math.max(0, messageRoom() - imagesLength(others) - IMAGE_JSON_CHARS);
}

/**
 * How many base64 characters each picture of a message gets of `room`. One that wants less than an even share gets
 * what it wants, and the rest share what it leaves; one that is `fixed` (its bytes cannot be made fewer) is served
 * first.
 */
export function shareRoom(wants: readonly { size: number; fixed?: boolean }[], room: number): number[] {
  const shares = wants.map(() => 0);
  const order = wants.map((want, i) => ({ ...want, i }));
  order.sort((a, b) => Number(b.fixed ?? false) - Number(a.fixed ?? false) || a.size - b.size);
  let left = room;
  order.forEach(({ i, size, fixed }, served) => {
    const even = Math.floor(left / (order.length - served)) - IMAGE_JSON_CHARS;
    shares[i] = fixed ? size : Math.max(0, Math.min(size, even));
    left -= shares[i] + IMAGE_JSON_CHARS;
  });
  return shares;
}

/** One way of encoding the edited image. */
export interface Encoding {
  mime: 'image/png' | 'image/jpeg';
  /** A JPEG's quality, 0 to 1. */
  quality?: number;
  /** The share of its width and height the image is saved at, below 1, when no encoding of it whole fits. */
  scale?: number;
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

/** Types that hold drawings and screenshots, whose edges a JPEG blurs. */
const DRAWN = new Set(['image/png', VECTOR_MIME, 'image/bmp', 'image/x-ms-bmp']);

/**
 * The encodings an edited image is tried in, by what it came as. A PNG (a screenshot, a diagram), an SVG or a BMP is
 * tried as a PNG first and becomes a JPEG only when the PNG does not fit. Every other source is taken for a photo, whatever its type
 * (JPEG, WebP, GIF, HEIC, or one the page cannot name), and is saved as a JPEG: as a PNG it would be several times its
 * size, and too large to send.
 */
export function exportAttempts(sourceMime: string): Encoding[] {
  return DRAWN.has(sourceMime) ? EXPORT_ATTEMPTS : EXPORT_ATTEMPTS.filter((a) => a.mime === 'image/jpeg');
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

/** An image saved at less than this share of its width and height would say nothing. */
const LEAST_SCALE = 0.1;

/**
 * How to save an image so it fits in `room` base64 characters: the first encoding that fits at its full size (see
 * exportAttempts for the order), else the last of them at the largest scale that fits. Undefined when even a tenth of
 * its size does not. `sizeOf` encodes on demand and says how many bytes came out; it is asked for an encoding only
 * once the ones before it were turned down, since encoding a large image is slow.
 */
export async function pickExport(
  sourceMime: string,
  room: number,
  sizeOf: (encoding: Encoding) => number | Promise<number>,
): Promise<Encoding | undefined> {
  const attempts = exportAttempts(sourceMime);
  let size = 0;
  for (const encoding of attempts) {
    size = base64Length(await sizeOf(encoding));
    if (size <= room) return encoding;
  }
  let scale = 1;
  for (;;) {
    // A JPEG's bytes shrink a little slower than its area does, so the power is above a half: the next one mostly fits.
    scale *= Math.min(0.95, (room / size) ** 0.6);
    if (scale < LEAST_SCALE) return undefined;
    const smaller = { ...attempts[attempts.length - 1], scale };
    size = base64Length(await sizeOf(smaller));
    if (size <= room) return smaller;
  }
}
