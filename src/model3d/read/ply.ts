import { checkTriangleCount, EXPORT_AGAIN, type Mesh, ModelError } from '../mesh';
import { parseNumber } from './numbers';

/** Bytes per PLY scalar type, under both its spellings. */
const SCALAR_BYTES: Record<string, number> = {
  char: 1,
  int8: 1,
  uchar: 1,
  uint8: 1,
  short: 2,
  int16: 2,
  ushort: 2,
  uint16: 2,
  int: 4,
  int32: 4,
  uint: 4,
  uint32: 4,
  float: 4,
  float32: 4,
  double: 8,
  float64: 8,
};

type Property = { name: string; type: string } | { name: string; list: true; countType: string; type: string };
interface Element {
  name: string;
  count: number;
  properties: Property[];
}

/** One value at a time from the body, as text words or little-endian binary. */
interface Body {
  scalar(type: string): number;
}

/**
 * Reads a PLY, ASCII or binary little-endian: `vertex` x, y and z, and `face` vertex lists (`vertex_indices` or
 * `vertex_index`), fanned into triangles. Other elements and properties are read past and ignored. Big-endian
 * files, which current tools no longer write, are refused in words.
 */
export function readPly(bytes: Uint8Array, name: string): Mesh {
  const { elements, format, bodyStart } = readHeader(bytes, name);
  const body =
    format === 'ascii' ? textBody(bytes.subarray(bodyStart), name) : binaryBody(bytes.subarray(bodyStart), name);
  const remaining = bytes.byteLength - bodyStart;
  for (const element of elements) {
    const least = element.count * leastBytes(element, format);
    if (least > remaining) {
      throw new ModelError(
        `${name} says it has ${element.count.toLocaleString('en-US')} ${element.name} elements, more than its ` +
          `${remaining.toLocaleString('en-US')} bytes could hold: the file is damaged or truncated. ${EXPORT_AGAIN}`,
      );
    }
  }
  const faces = elements.find((e) => e.name === 'face');
  if (faces) checkTriangleCount(faces.count, name);

  let positions: Float32Array = new Float32Array(0);
  const triangles: number[] = [];
  for (const element of elements) {
    if (element.name === 'vertex') positions = readVertices(element, body, name);
    else if (element.name === 'face') readFaces(element, body, triangles, name);
    // An element with no properties takes no bytes, so its count can't be checked against the file's size; it holds
    // nothing, and is skipped rather than looped over (a count of 2^53 would never finish).
    else if (element.properties.length > 0) for (let i = 0; i < element.count; i++) readValues(element, body);
  }
  return { positions, triangles: Uint32Array.from(triangles) };
}

function readHeader(bytes: Uint8Array, name: string) {
  const head = new TextDecoder('latin1').decode(bytes.subarray(0, Math.min(bytes.byteLength, 65536)));
  const end = /(^|\n)end_header\r?\n/.exec(head);
  if (!head.startsWith('ply') || !end) {
    throw new ModelError(
      `${name} isn't a complete PLY file: it needs a "ply" line first and an "end_header" line. ` +
        'Check that it is a PLY file, or export the part again as PLY.',
    );
  }
  const bodyStart = end.index + end[0].length;
  const lines = head.slice(0, end.index).split(/\r?\n/);
  let format: 'ascii' | 'binary' | undefined;
  const elements: Element[] = [];
  for (const line of lines.slice(1)) {
    const words = line.trim().split(/\s+/);
    if (words[0] === 'format') {
      if (words[1] === 'ascii') format = 'ascii';
      else if (words[1] === 'binary_little_endian') format = 'binary';
      else {
        throw new ModelError(
          `${name} is a "${words[1]}" PLY, and quail reads ASCII and binary little-endian PLY. Save it as one of those.`,
        );
      }
    } else if (words[0] === 'element') {
      const count = Number(words[2]);
      if (!words[1] || !Number.isSafeInteger(count) || count < 0) {
        throw new ModelError(`${name}'s header has an element line it can't read: "${line.trim()}". ${EXPORT_AGAIN}`);
      }
      elements.push({ name: words[1], count, properties: [] });
    } else if (words[0] === 'property') {
      const element = elements.at(-1);
      const property = parseProperty(words);
      if (!element || !property) {
        throw new ModelError(`${name}'s header has a property line it can't read: "${line.trim()}". ${EXPORT_AGAIN}`);
      }
      element.properties.push(property);
    }
  }
  if (!format)
    throw new ModelError(`${name}'s header has no "format" line, so quail can't tell how to read it. ${EXPORT_AGAIN}`);
  return { elements, format, bodyStart };
}

function parseProperty(words: string[]): Property | undefined {
  if (words[1] === 'list') {
    const [, , countType, type, name] = words;
    if (!name || !Object.hasOwn(SCALAR_BYTES, countType) || !Object.hasOwn(SCALAR_BYTES, type)) return undefined;
    return { name, list: true, countType, type };
  }
  const [, type, name] = words;
  if (!name || !Object.hasOwn(SCALAR_BYTES, type)) return undefined;
  return { name, type };
}

/** The fewest bytes one element can take, to refuse a header's impossible count before allocating for it. */
function leastBytes(element: Element, format: 'ascii' | 'binary'): number {
  // An ASCII value is at least a digit and a separator; a list is at least its count.
  if (format === 'ascii') return 2 * element.properties.length;
  return element.properties.reduce((sum, p) => sum + SCALAR_BYTES['list' in p ? p.countType : p.type], 0);
}

function readVertices(element: Element, body: Body, name: string): Float32Array {
  const axes = ['x', 'y', 'z'].map((axis) => element.properties.findIndex((p) => p.name === axis && !('list' in p)));
  if (axes.some((i) => i < 0))
    throw new ModelError(
      `${name}'s vertices have no x, y and z properties. Export the part again with vertex positions.`,
    );
  const positions = new Float32Array(element.count * 3);
  for (let i = 0; i < element.count; i++) {
    const values = readValues(element, body);
    for (let k = 0; k < 3; k++) positions[3 * i + k] = values[axes[k]] as number;
  }
  return positions;
}

function readFaces(element: Element, body: Body, triangles: number[], name: string): void {
  const index = element.properties.findIndex(
    (p) => (p.name === 'vertex_indices' || p.name === 'vertex_index') && 'list' in p,
  );
  if (index < 0)
    throw new ModelError(`${name}'s faces have no vertex_indices list. Export the part again as a mesh with faces.`);
  for (let i = 0; i < element.count; i++) {
    const corners = readValues(element, body)[index] as number[];
    if (corners.some((c) => c < 0 || !Number.isInteger(c))) {
      throw new ModelError(
        `${name}'s face ${i + 1} has a vertex index that isn't a whole number from 0. ${EXPORT_AGAIN}`,
      );
    }
    for (let k = 1; k + 1 < corners.length; k++) triangles.push(corners[0], corners[k], corners[k + 1]);
  }
  checkTriangleCount(triangles.length / 3, name);
}

/** One element's values in property order: a number per scalar, an array per list. */
function readValues(element: Element, body: Body): (number | number[])[] {
  return element.properties.map((p) => {
    if (!('list' in p)) return body.scalar(p.type);
    const count = body.scalar(p.countType);
    const items: number[] = [];
    for (let k = 0; k < count; k++) items.push(body.scalar(p.type));
    return items;
  });
}

function endsEarly(name: string): ModelError {
  return new ModelError(
    `${name} ends early: it has fewer values than its header promises, so it is probably truncated. ${EXPORT_AGAIN}`,
  );
}

function textBody(bytes: Uint8Array, name: string): Body {
  const text = new TextDecoder().decode(bytes);
  const words = /\S+/g;
  return {
    scalar() {
      const match = words.exec(text);
      if (!match) throw endsEarly(name);
      const value = parseNumber(match[0]);
      if (value === undefined)
        throw new ModelError(`${name} has "${match[0]}" where a number belongs. ${EXPORT_AGAIN}`);
      return value;
    },
  };
}

function binaryBody(bytes: Uint8Array, name: string): Body {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 0;
  return {
    scalar(type) {
      const size = SCALAR_BYTES[type];
      if (offset + size > view.byteLength) throw endsEarly(name);
      const at = offset;
      offset += size;
      switch (type) {
        case 'char':
        case 'int8':
          return view.getInt8(at);
        case 'uchar':
        case 'uint8':
          return view.getUint8(at);
        case 'short':
        case 'int16':
          return view.getInt16(at, true);
        case 'ushort':
        case 'uint16':
          return view.getUint16(at, true);
        case 'int':
        case 'int32':
          return view.getInt32(at, true);
        case 'uint':
        case 'uint32':
          return view.getUint32(at, true);
        case 'float':
        case 'float32':
          return view.getFloat32(at, true);
        default:
          return view.getFloat64(at, true);
      }
    },
  };
}
