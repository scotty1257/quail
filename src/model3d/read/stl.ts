import { checkTriangleCount, EXPORT_AGAIN, type Mesh, ModelError } from '../mesh';
import { parseNumber } from './numbers';

/** A binary STL: an 80-byte header, a uint32 triangle count, then 50 bytes a triangle. */
const HEADER_BYTES = 84;
const TRIANGLE_BYTES = 50;

/**
 * Reads an STL, text or binary. The file is binary when its size is exactly what its triangle count says
 * (84 + 50·n bytes), not when its header lacks `solid`: many exporters start a binary header with `solid` too.
 */
export function readStl(bytes: Uint8Array, name: string): Mesh {
  if (isBinaryStl(bytes)) return readBinaryStl(bytes, name);
  return readTextStl(bytes, name);
}

function isBinaryStl(bytes: Uint8Array): boolean {
  if (bytes.byteLength < HEADER_BYTES) return false;
  return HEADER_BYTES + TRIANGLE_BYTES * claimedTriangles(bytes) === bytes.byteLength;
}

function claimedTriangles(bytes: Uint8Array): number {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(80, true);
}

function readBinaryStl(bytes: Uint8Array, name: string): Mesh {
  const count = claimedTriangles(bytes);
  checkTriangleCount(count, name);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const positions = new Float32Array(count * 9);
  for (let t = 0; t < count; t++) {
    // Skip the stored normal (12 bytes): it is often wrong or zero, and topology works from the corners.
    const base = HEADER_BYTES + TRIANGLE_BYTES * t + 12;
    for (let k = 0; k < 9; k++) positions[9 * t + k] = view.getFloat32(base + 4 * k, true);
  }
  const triangles = new Uint32Array(count * 3);
  for (let i = 0; i < triangles.length; i++) triangles[i] = i;
  return { positions, triangles };
}

/**
 * The refusal for a file with a binary STL's NUL bytes whose size doesn't match its triangle count: the likeliest
 * story is a binary file cut short.
 */
function truncatedBinary(bytes: Uint8Array, name: string): ModelError {
  const count = claimedTriangles(bytes);
  const needed = HEADER_BYTES + TRIANGLE_BYTES * count;
  return new ModelError(
    `${name} looks like a binary STL, but its header promises ${count.toLocaleString('en-US')} triangles ` +
      `(${needed.toLocaleString('en-US')} bytes) and the file has ${bytes.byteLength.toLocaleString('en-US')} bytes: ` +
      `it is probably truncated. ${EXPORT_AGAIN}`,
  );
}

function looksBinary(bytes: Uint8Array): boolean {
  return bytes.byteLength >= HEADER_BYTES && bytes.indexOf(0, 80) >= 0;
}

/** A word-at-a-time reader over the text, which keeps track of the facet it is in for error messages. */
class Words {
  private readonly pattern = /\S+/g;
  constructor(private readonly text: string) {}

  next(): string | undefined {
    const match = this.pattern.exec(this.text);
    return match ? match[0] : undefined;
  }

  /** Skips to the start of the next line (a `solid` or `endsolid` line's name may hold any words). */
  skipLine(): void {
    const end = this.text.indexOf('\n', this.pattern.lastIndex);
    this.pattern.lastIndex = end < 0 ? this.text.length : end + 1;
  }
}

function readTextStl(bytes: Uint8Array, name: string): Mesh {
  // A text STL never holds a NUL byte, so one means a binary STL whose size didn't match its count.
  if (looksBinary(bytes)) throw truncatedBinary(bytes, name);
  const text = new TextDecoder().decode(bytes);
  if (!/^\s*solid\b/.test(text)) {
    throw new ModelError(
      `${name} isn't an STL file: a text STL starts with "solid", and it is too short to be binary. ` +
        'Check that it is an STL file, or export the part again as STL.',
    );
  }
  const words = new Words(text);
  const positions: number[] = [];
  const triangles: number[] = [];
  let facet = 0;
  let ended = false;

  const expectWord = (word: string) => {
    const got = words.next();
    if (got === undefined)
      throw new ModelError(`${name} ends in the middle of facet ${facet}: it is probably truncated. ${EXPORT_AGAIN}`);
    if (got.toLowerCase() !== word)
      throw new ModelError(
        `${name} isn't a valid STL: facet ${facet} has "${got}" where "${word}" belongs. ${EXPORT_AGAIN}`,
      );
  };
  const readNumber = () => {
    const got = words.next();
    if (got === undefined)
      throw new ModelError(`${name} ends in the middle of facet ${facet}: it is probably truncated. ${EXPORT_AGAIN}`);
    const value = parseNumber(got);
    if (value === undefined)
      throw new ModelError(
        `${name} isn't a valid STL: facet ${facet} has "${got}" where a number belongs. ${EXPORT_AGAIN}`,
      );
    return value;
  };

  for (let word = words.next(); word !== undefined; word = words.next()) {
    const keyword = word.toLowerCase();
    if (keyword === 'solid' || keyword === 'endsolid') {
      ended = keyword === 'endsolid';
      words.skipLine();
      continue;
    }
    if (keyword !== 'facet')
      throw new ModelError(`${name} isn't a valid STL: it has "${word}" where a facet should start. ${EXPORT_AGAIN}`);
    facet++;
    expectWord('normal');
    for (let k = 0; k < 3; k++) readNumber();
    expectWord('outer');
    expectWord('loop');
    const first = positions.length / 3;
    let corners = 0;
    for (;;) {
      const next = words.next();
      if (next === undefined)
        throw new ModelError(`${name} ends in the middle of facet ${facet}: it is probably truncated. ${EXPORT_AGAIN}`);
      if (next.toLowerCase() === 'endloop') break;
      if (next.toLowerCase() !== 'vertex') {
        throw new ModelError(
          `${name} isn't a valid STL: facet ${facet} has "${next}" where "vertex" or "endloop" belongs. ${EXPORT_AGAIN}`,
        );
      }
      positions.push(readNumber(), readNumber(), readNumber());
      corners++;
    }
    expectWord('endfacet');
    // A loop of more than three corners is a convex polygon some writers emit; fan it into triangles.
    for (let k = 1; k + 1 < corners; k++) triangles.push(first, first + k, first + k + 1);
    checkTriangleCount(triangles.length / 3, name);
  }
  // Without its endsolid line the file was most likely cut off between two facets, and would show half a part.
  if (!ended)
    throw new ModelError(
      `${name} ends after facet ${facet} without its "endsolid" line: it is probably truncated. ${EXPORT_AGAIN}`,
    );
  return { positions: Float32Array.from(positions), triangles: Uint32Array.from(triangles) };
}
