import { crc32, deflateSync } from 'node:zlib';

/** Pictures for tests, made here so that no test needs a file. */

function pngChunk(type: string, data: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const size = Buffer.alloc(4);
  size.writeUInt32BE(data.length);
  const sum = Buffer.alloc(4);
  sum.writeUInt32BE(crc32(body));
  return Buffer.concat([size, body, sum]);
}

const PNG_START = Buffer.from('89504e470d0a1a0a', 'hex');

/** A PNG of `width` × `height` coloured points that don't compress to nothing, with `extra` chunks after its header. */
export function png(width: number, height: number, extra: Buffer = Buffer.alloc(0)): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2], 8); // 8 bits for each of red, green and blue
  const rows = Buffer.alloc(height * (1 + width * 3));
  for (let i = 0; i < rows.length; i++) rows[i] = i % (1 + width * 3) === 0 ? 0 : (i * 31 + (i >> 5) * 17) & 255;
  const data = pngChunk('IDAT', deflateSync(rows));
  return Buffer.concat([PNG_START, pngChunk('IHDR', header), extra, data, pngChunk('IEND', Buffer.alloc(0))]);
}

/** A PNG that says it is of a size it has no points for. */
export function pngOfSize(width: number, height: number): Buffer {
  const made = png(2, 2);
  made.writeUInt32BE(width, 16);
  made.writeUInt32BE(height, 20);
  made.writeUInt32BE(crc32(made.subarray(12, 29)), 29);
  return made;
}

/** One black point as WebP, and one coloured point as the kind of WebP that loses nothing. */
export const WEBP = Buffer.from(
  '52494646240000005745425056503820180000003001009d012a0100010003003425a400037000fefb940000',
  'hex',
);
export const LOSSLESS_WEBP = Buffer.from('5249464618000000574542505650384c0c0000002f000000002840ff0bd0ff00', 'hex');

/** A GIF of two pictures, each of one point: the first is red and the second blue. */
export const GIF = Buffer.concat([
  Buffer.from('GIF89a', 'latin1'),
  Buffer.from([1, 0, 1, 0, 0x80, 0, 0, 255, 0, 0, 0, 0, 255]),
  ...[0x44, 0x4c].map((code) => Buffer.from([0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2, 2, code, 1, 0])),
  Buffer.from([0x3b]),
]);

/** The width and height that a PNG's header gives. */
export const pngSize = (bytes: Buffer): [number, number] => [bytes.readUInt32BE(16), bytes.readUInt32BE(20)];
