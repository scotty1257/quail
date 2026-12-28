import { crc32, deflateSync, inflateSync } from 'node:zlib';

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

/** A PNG with these rows, each a filter byte and its points, which are of the kind `colorType`; `extra` are chunks. */
function pngOf(width: number, height: number, colorType: number, rows: Buffer, extra: Buffer): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, colorType], 8); // 8 bits for each number of a point
  const data = pngChunk('IDAT', deflateSync(rows));
  return Buffer.concat([PNG_START, pngChunk('IHDR', header), extra, data, pngChunk('IEND', Buffer.alloc(0))]);
}

/** A PNG of `width` × `height` coloured points that don't compress to nothing. */
export function png(width: number, height: number): Buffer {
  const rows = Buffer.alloc(height * (1 + width * 3));
  for (let i = 0; i < rows.length; i++) rows[i] = i % (1 + width * 3) === 0 ? 0 : (i * 31 + (i >> 5) * 17) & 255;
  return pngOf(width, height, 2, rows, Buffer.alloc(0));
}

/** The ways a PNG can have points that are seen through. */
export type Transparency = 'colour' | 'grey' | 'palette';

/** A PNG of 40 × 30 points: the left half has ink of this grey, 0 to 255, and the right half can be seen through. */
export function inkPng(ink: number, how: Transparency = 'colour'): Buffer {
  const kinds = {
    colour: { type: 6, inked: [ink, ink, ink, 255], clear: [0, 0, 0, 0], extra: [] },
    grey: { type: 4, inked: [ink, 255], clear: [0, 0], extra: [] },
    palette: {
      type: 3,
      inked: [0],
      clear: [1],
      extra: [pngChunk('PLTE', Buffer.from([ink, ink, ink, 0, 0, 0])), pngChunk('tRNS', Buffer.from([255, 0]))],
    },
  };
  const { type, inked, clear, extra } = kinds[how];
  const row = [0, ...Array.from({ length: 40 }, (_, x) => (x < 20 ? inked : clear)).flat()];
  return pngOf(40, 30, type, Buffer.from(Array.from({ length: 30 }, () => row).flat()), Buffer.concat(extra));
}

/** The filters that a row of a PNG can be written with: what is added to each byte, from those left, above and both. */
const PNG_FILTERS: ((left: number, up: number, corner: number) => number)[] = [
  () => 0,
  (left) => left,
  (_, up) => up,
  (left, up) => (left + up) >> 1,
  (left, up, corner) => {
    const guess = left + up - corner;
    const [a, b, c] = [left, up, corner].map((n) => Math.abs(guess - n));
    if (a <= b && a <= c) return left;
    return b <= c ? up : corner;
  },
];

/** The numbers of each point of a PNG with 8 bits for each: 1 for grey, 3 for a colour, one more when it has alpha. */
export function pngPoints(bytes: Buffer): (x: number, y: number) => number[] {
  const data: Buffer[] = [];
  for (let at = 8; at < bytes.length; at += 12 + bytes.readUInt32BE(at))
    if (bytes.toString('latin1', at + 4, at + 8) === 'IDAT')
      data.push(bytes.subarray(at + 8, at + 8 + bytes.readUInt32BE(at)));
  const size = { 0: 1, 2: 3, 4: 2, 6: 4 }[bytes[25]];
  if (bytes[24] !== 8 || size === undefined) throw new Error(`a PNG of kind ${bytes[25]} in ${bytes[24]} bits`);
  const width = 1 + bytes.readUInt32BE(16) * size;
  const rows = inflateSync(Buffer.concat(data));
  const at = (x: number, y: number) => (x < 1 || y < 0 ? 0 : rows[y * width + x]);
  for (let y = 0; y * width < rows.length; y++)
    for (let x = 1; x < width; x++)
      rows[y * width + x] += PNG_FILTERS[rows[y * width]](
        at(x - size, y),
        at(x, y - 1),
        x > size ? at(x - size, y - 1) : 0,
      );
  return (x, y) => [...rows.subarray(y * width + 1 + x * size, y * width + 1 + (x + 1) * size)];
}

/** A JPEG of grey points that takes two bits for each 8 × 8 of them, so that a very large one is quick to make. */
export function greyJpeg(width: number, height: number): Buffer {
  const segment = (marker: number, data: number[]) =>
    Buffer.from([0xff, marker, (data.length + 2) >> 8, (data.length + 2) & 255, ...data]);
  // One code, a single 0, for "as the block before" and for "nothing more in this block".
  const code = (table: number) => segment(0xc4, [table, 1, ...new Array(15).fill(0), 0]);
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    segment(0xdb, [0, ...new Array(64).fill(1)]),
    segment(0xc0, [8, height >> 8, height & 255, width >> 8, width & 255, 1, 1, 0x11, 0]),
    code(0x00),
    code(0x10),
    segment(0xda, [1, 1, 0, 0, 63, 0]),
    Buffer.alloc(Math.ceil((Math.ceil(width / 8) * Math.ceil(height / 8)) / 4)),
    Buffer.from([0xff, 0xd9]),
  ]);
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
