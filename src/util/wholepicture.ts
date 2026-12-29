import { crc32 } from 'node:zlib';
import { imageMime } from '../tools/toolimages';

/**
 * Whether all of a picture is there. macOS converts what it has of a PNG, JPEG or BMP that was cut short, reports no
 * problem, and leaves the rest black or grey, so a model would take half a picture for the whole. It refuses a cut
 * GIF, TIFF, HEIC and AVIF itself.
 */

const isCritical = (type: Buffer) => (type[0] & 0x20) === 0;

/** Whether a PNG has its chunks up to the last one, those that make the picture with the right checksums. */
function isWholePng(bytes: Buffer): boolean {
  for (let at = 8; at + 12 <= bytes.length; ) {
    const end = at + 8 + bytes.readUInt32BE(at);
    if (end + 4 > bytes.length) return false;
    const type = bytes.subarray(at + 4, at + 8);
    if (isCritical(type) && crc32(bytes.subarray(at + 4, end)) !== bytes.readUInt32BE(end)) return false;
    if (type.toString('latin1') === 'IEND') return true;
    at = end + 4;
  }
  return false;
}

const START_OF_SCAN = 0xda;
const END_OF_JPEG = Buffer.from([0xff, 0xd9]);

/**
 * Whether a JPEG has its end. That is looked for after the segments before the picture: the small preview that cameras
 * put in one of those has an end of its own. In the picture itself these two bytes can stand for nothing else.
 */
function isWholeJpeg(bytes: Buffer): boolean {
  let at = 2;
  while (at + 4 <= bytes.length && bytes[at] === 0xff && bytes[at + 1] !== START_OF_SCAN)
    at += bytes[at + 1] === 0xff ? 1 : 2 + bytes.readUInt16BE(at + 2);
  return bytes[at + 1] === START_OF_SCAN && bytes.includes(END_OF_JPEG, at + 2);
}

/** Whether a BMP has all its rows. One that is compressed doesn't say how long it is, so macOS has to tell. */
function isWholeBmp(bytes: Buffer): boolean {
  if (bytes.length < 34) return false;
  const [start, width, height] = [bytes.readUInt32LE(10), bytes.readInt32LE(18), bytes.readInt32LE(22)];
  const [bits, compression] = [bytes.readUInt16LE(28), bytes.readUInt32LE(30)];
  if (compression !== 0 && compression !== 3) return true;
  const row = Math.ceil((width * bits) / 32) * 4;
  return start + row * Math.abs(height) <= bytes.length;
}

/** Whether the picture in `bytes` is all there, as far as its own format says; true for a format without a check. */
export function isWholePicture(bytes: Buffer): boolean {
  if (bytes.toString('latin1', 0, 2) === 'BM') return isWholeBmp(bytes);
  switch (imageMime(bytes)) {
    case 'image/png':
      return isWholePng(bytes);
    case 'image/jpeg':
      return isWholeJpeg(bytes);
    case 'image/webp':
      return bytes.readUInt32LE(4) + 8 <= bytes.length;
    default:
      return true;
  }
}
