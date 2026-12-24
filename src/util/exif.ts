/**
 * The EXIF orientation of a JPEG. A phone saves a photo with its pixels as the sensor lies and a tag that says how to
 * turn them. Browsers and the Finder read the tag; model servers don't: llama.cpp's image reader (tools/mtmd, on wuffs)
 * gives a tagged photo exactly as it gives the same one untagged, so the model saw it on its side. The terminal and the
 * page turn such a photo before it goes, each with the decoder it has (convertpicture.ts, web/src/fitpictures.ts); this
 * is what they share. Bytes only, no Node, since the page loads it.
 */

const UPRIGHT = 1;
const ORIENTATION_TAG = 0x0112;
/** The marker of the segments EXIF and XMP go in. */
const APP1 = 0xe1;
const START_OF_SCAN = 0xda;
const EXIF = [...'Exif\0\0'].map((c) => c.charCodeAt(0));

interface Segment {
  marker: number;
  /** From its 0xFF to the byte after it. */
  start: number;
  end: number;
}

const isMetadata = ({ marker }: Segment) => marker === APP1;

/** The segments before a JPEG's picture data, as far as they can be read; none for anything that is no JPEG. */
function segments(jpeg: Uint8Array): Segment[] {
  const found: Segment[] = [];
  if (jpeg[0] !== 0xff || jpeg[1] !== 0xd8) return found;
  let start = 2;
  while (start + 4 <= jpeg.length && jpeg[start] === 0xff && jpeg[start + 1] !== START_OF_SCAN) {
    const length = (jpeg[start + 2] << 8) | jpeg[start + 3];
    const end = start + 2 + length;
    if (length < 2 || end > jpeg.length) break;
    found.push({ marker: jpeg[start + 1], start, end });
    start = end;
  }
  return found;
}

/** Where a JPEG's orientation is written, and in which byte order; undefined when it has none. */
function orientationAt(jpeg: Uint8Array): { view: DataView; at: number; little: boolean } | undefined {
  const segment = segments(jpeg).find((s) => isMetadata(s) && EXIF.every((byte, i) => jpeg[s.start + 4 + i] === byte));
  if (!segment) return undefined;
  const tiff = segment.start + 4 + EXIF.length;
  const view = new DataView(jpeg.buffer, jpeg.byteOffset + tiff, segment.end - tiff);
  if (view.byteLength < 8) return undefined;
  const little = view.getUint16(0) === 0x4949;
  const directory = view.getUint32(4, little);
  if (directory + 2 > view.byteLength) return undefined;
  const entries = view.getUint16(directory, little);
  for (let i = 0; i < entries; i += 1) {
    const entry = directory + 2 + i * 12;
    if (entry + 12 > view.byteLength) return undefined;
    if (view.getUint16(entry, little) === ORIENTATION_TAG) return { view, at: entry + 8, little };
  }
  return undefined;
}

/** How a photo's pixels are to be turned to stand upright, 2 to 8 as EXIF numbers it; 1 when they do already. */
export function photoTurn(photo: Uint8Array): number {
  const found = orientationAt(photo);
  const turn = found?.view.getUint16(found.at, found.little) ?? UPRIGHT;
  return turn >= 1 && turn <= 8 ? turn : UPRIGHT;
}

/**
 * `made`, the upright copy of `original`, with the original's EXIF and XMP in place of its own and an orientation of
 * upright: a reader that does turn photos must not turn this one again. The rest of the metadata, the place it was
 * taken included, stays as the owner's file has it: turning a photo is no reason to add or remove any.
 */
export function withMetadataOf(original: Uint8Array, made: Uint8Array): Uint8Array<ArrayBuffer> {
  const parts = [made.subarray(0, 2), ...metadataOf(original)];
  let from = 2;
  for (const { start, end } of segments(made).filter(isMetadata)) {
    parts.push(made.subarray(from, start));
    from = end;
  }
  parts.push(made.subarray(from));
  const whole = new Uint8Array(parts.reduce((length, part) => length + part.length, 0));
  let at = 0;
  for (const part of parts) {
    whole.set(part, at);
    at += part.length;
  }
  const orientation = orientationAt(whole);
  orientation?.view.setUint16(orientation.at, UPRIGHT, orientation.little);
  return whole;
}

/** A JPEG's EXIF and XMP segments. */
function metadataOf(jpeg: Uint8Array): Uint8Array[] {
  return segments(jpeg)
    .filter(isMetadata)
    .map(({ start, end }) => jpeg.subarray(start, end));
}

/** How many bytes withMetadataOf adds to a copy of this photo at most. */
export const metadataSize = (photo: Uint8Array): number =>
  metadataOf(photo).reduce((size, segment) => size + segment.length, 0);
