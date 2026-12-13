import { EXPORT_AGAIN, type Mesh, ModelError } from '../mesh';
import { type Affine, compose, MeshAssembly } from './assemble';

/** 'glTF', 'JSON' and 'BIN\0' as the little-endian uint32s a .glb stores. */
const GLB_MAGIC = 0x46546c67;
const JSON_CHUNK = 0x4e4f534a;
const BIN_CHUNK = 0x004e4942;
const FLOAT = 5126;
/** The componentTypes indices may have (unsigned byte, short, int), and the bytes each takes. */
const INDEX_TYPES = [5121, 5123, 5125];
const INDEX_BYTES = [1, 2, 4];
const COMPRESSION = ['KHR_draco_mesh_compression', 'EXT_meshopt_compression', 'KHR_meshopt_compression'];
/** What one of each list is called in a refusal. */
const LABEL: Record<string, string> = {
  accessors: 'accessor',
  bufferViews: 'buffer view',
  meshes: 'mesh',
  nodes: 'node',
  scenes: 'scene',
};

/**
 * glTF is Y up, quail Z up: (x, y, z) → (x, −z, y), a quarter turn about x, so handedness and winding are kept.
 * glTF lengths are metres (the specification fixes them), so the part says 'm'.
 */
const Y_UP_TO_Z_UP: Affine = [1, 0, 0, 0, 0, 0, -1, 0, 0, 1, 0, 0];

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

/**
 * Reads glTF 2.0, a binary .glb or a .gltf whose buffers are embedded as base64 `data:` URIs, whichever the bytes
 * are. It never reads another file or fetches a URL the file names: a buffer kept elsewhere is refused. The default
 * scene's node tree (every root node when there is no scene) places each mesh; triangles, strips and fans are read,
 * points and lines skipped; materials, textures, animations, skins and cameras are ignored. Sparse accessors and
 * Draco or meshopt compression are refused in words.
 */
export function readGltf(bytes: Uint8Array, name: string): Mesh {
  const glb = bytes.byteLength >= 4 && view(bytes).getUint32(0, true) === GLB_MAGIC;
  const { json, bin } = glb ? splitGlb(bytes, name) : { json: parseJson(bytes, name), bin: undefined };
  return new Gltf(json, bin, name).mesh();
}

const view = (bytes: Uint8Array) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

function damaged(name: string, detail: string): ModelError {
  return new ModelError(`${name} isn't a valid glTF file: ${detail}. ${EXPORT_AGAIN}`);
}

/** A .glb's JSON chunk, parsed, and its first BIN chunk: a 12-byte header, then chunks of length, type and data. */
function splitGlb(bytes: Uint8Array, name: string): { json: Json; bin?: Uint8Array } {
  const data = view(bytes);
  if (bytes.byteLength < 20) throw damaged(name, 'it ends inside its header, so it is probably truncated');
  const version = data.getUint32(4, true);
  if (version !== 2)
    throw new ModelError(`${name} is glTF version ${version}, and quail reads glTF 2.0. ${EXPORT_AGAIN}`);
  const length = data.getUint32(8, true);
  if (length > bytes.byteLength) {
    throw damaged(
      name,
      `its header says ${length} bytes and the file has ${bytes.byteLength}, so it is probably truncated`,
    );
  }
  let json: Json | undefined;
  let bin: Uint8Array | undefined;
  for (let offset = 12; offset + 8 <= length; ) {
    const size = data.getUint32(offset, true);
    const type = data.getUint32(offset + 4, true);
    const start = offset + 8;
    if (start + size > length) throw damaged(name, `a chunk of ${size} bytes runs past the end of the file`);
    const chunk = bytes.subarray(start, start + size);
    if (!json) {
      if (type !== JSON_CHUNK) throw damaged(name, 'its first chunk is not its JSON');
      json = parseJson(chunk, name);
    } else if (type === BIN_CHUNK && !bin) bin = chunk;
    offset = start + size;
  }
  if (!json) throw damaged(name, 'it has no JSON chunk');
  return { json, bin };
}

function parseJson(bytes: Uint8Array, name: string): Json {
  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw damaged(name, "its JSON can't be read");
  }
  if (!isObject(json)) throw damaged(name, 'its JSON is not an object');
  return json;
}

/** One glTF document: every number taken from it is checked before it indexes a buffer or sizes an array. */
class Gltf {
  private readonly buffers: Uint8Array[];

  constructor(
    private readonly json: Json,
    bin: Uint8Array | undefined,
    private readonly name: string,
  ) {
    const compression = list(json.extensionsRequired).find((e) => COMPRESSION.includes(e as string));
    if (compression) {
      throw new ModelError(
        `${name} is compressed with ${compression}, which quail doesn't read. Export it again without compression.`,
      );
    }
    this.buffers = list(json.buffers).map((buffer, i) => this.buffer(buffer, i, bin));
  }

  mesh(): Mesh {
    const assembly = new MeshAssembly(this.name);
    const nodes = list(this.json.nodes);
    const seen = new Uint8Array(nodes.length);
    const stack = this.roots(nodes).map((node) => ({ node, parent: Y_UP_TO_Z_UP }));
    for (let next = stack.pop(); next; next = stack.pop()) {
      const node = this.entry('nodes', next.node);
      // Nodes form trees: a node reached twice is a cycle or shared, and walking it again could repeat without end.
      if (seen[next.node]) throw damaged(this.name, `node ${next.node} appears in its node tree more than once`);
      seen[next.node] = 1;
      const map = compose(next.parent, this.placement(node, next.node));
      if (node.mesh !== undefined) {
        for (const primitive of list(this.entry('meshes', this.int(node.mesh, 'a node mesh')).primitives)) {
          assembly.place();
          this.primitive(isObject(primitive) ? primitive : {}, map, assembly);
        }
      }
      for (const child of list(node.children).toReversed())
        stack.push({ node: this.int(child, 'a child'), parent: map });
    }
    return assembly.mesh('m');
  }

  /** The default scene's root nodes, last first for the stack; every node no node names as a child without one. */
  private roots(nodes: unknown[]): number[] {
    const scenes = list(this.json.scenes);
    if (scenes.length > 0) {
      const scene = this.entry('scenes', this.int(this.json.scene ?? 0, 'the scene'));
      return list(scene.nodes)
        .map((n) => this.int(n, 'a scene node'))
        .toReversed();
    }
    const children = new Set(nodes.flatMap((node) => (isObject(node) ? list(node.children) : [])));
    return nodes.flatMap((_, i) => (children.has(i) ? [] : [i])).toReversed();
  }

  /** A node's own placement: its column-major `matrix`, or translation · rotation (x, y, z, w) · scale. */
  private placement(node: Json, index: number): Affine {
    const what = `node ${index}`;
    if (node.matrix !== undefined) {
      const m = this.numbers(node.matrix, 16, what);
      return [m[0], m[4], m[8], m[12], m[1], m[5], m[9], m[13], m[2], m[6], m[10], m[14]];
    }
    const [tx, ty, tz] = node.translation === undefined ? [0, 0, 0] : this.numbers(node.translation, 3, what);
    const [x, y, z, w] = node.rotation === undefined ? [0, 0, 0, 1] : this.numbers(node.rotation, 4, what);
    const [sx, sy, sz] = node.scale === undefined ? [1, 1, 1] : this.numbers(node.scale, 3, what);
    // biome-ignore format: the rotation matrix reads as three rows
    return [
      (1 - 2 * (y * y + z * z)) * sx, 2 * (x * y - z * w) * sy, 2 * (x * z + y * w) * sz, tx,
      2 * (x * y + z * w) * sx, (1 - 2 * (x * x + z * z)) * sy, 2 * (y * z - x * w) * sz, ty,
      2 * (x * z - y * w) * sx, 2 * (y * z + x * w) * sy, (1 - 2 * (x * x + y * y)) * sz, tz,
    ];
  }

  /** Adds one primitive placed by `map`: triangles (mode 4, the default), strips (5) and fans (6); others skipped. */
  private primitive(primitive: Json, map: Affine, assembly: MeshAssembly): void {
    const mode = this.int(primitive.mode ?? 4, 'a primitive mode');
    if (mode > 6) throw damaged(this.name, `a primitive has mode ${mode}, and glTF modes run from 0 to 6`);
    if (mode < 4) return;
    const attributes = isObject(primitive.attributes) ? primitive.attributes : {};
    if (attributes.POSITION === undefined) throw damaged(this.name, 'a primitive has no POSITION attribute');
    const positionIndex = this.int(attributes.POSITION, 'a POSITION attribute');
    const position = this.accessor(positionIndex);
    if (position.type !== 'VEC3' || position.componentType !== FLOAT) {
      throw new ModelError(
        `${this.name} stores its positions as other than 32-bit float triples, which quail doesn't read. ` +
          'Export it again without quantization or compression.',
      );
    }
    const vertices = this.layout(position, positionIndex, 12);
    const indexAccessor = primitive.indices === undefined ? undefined : this.int(primitive.indices, 'indices');
    const corners =
      indexAccessor === undefined ? vertices.count : this.int(this.accessor(indexAccessor).count, 'a count');
    assembly.check(vertices.count, mode === 4 ? Math.floor(corners / 3) : Math.max(0, corners - 2));
    const points = new Float32Array(vertices.count * 3);
    for (let i = 0; i < points.length; i++) {
      points[i] = vertices.data.getFloat32(vertices.start + Math.floor(i / 3) * vertices.stride + 4 * (i % 3), true);
    }
    const order =
      indexAccessor === undefined
        ? Uint32Array.from({ length: vertices.count }, (_, i) => i)
        : this.indices(indexAccessor);
    assembly.add(points, triangulate(mode, order), map);
  }

  private indices(index: number): Uint32Array {
    const accessor = this.accessor(index);
    const bytes = INDEX_BYTES[INDEX_TYPES.indexOf(accessor.componentType as number)];
    if (accessor.type !== 'SCALAR' || !bytes) throw damaged(this.name, `accessor ${index} can't hold indices`);
    const { data, start, stride, count } = this.layout(accessor, index, bytes);
    const read = bytes === 1 ? data.getUint8 : bytes === 2 ? data.getUint16 : data.getUint32;
    return Uint32Array.from({ length: count }, (_, i) => read.call(data, start + i * stride, true));
  }

  private accessor(index: number): Json {
    const accessor = this.entry('accessors', index);
    if (accessor.sparse !== undefined) {
      throw new ModelError(
        `${this.name} stores accessor ${index} as a sparse accessor, which quail doesn't read. ` +
          'Export it again without sparse accessors or compression.',
      );
    }
    return accessor;
  }

  /** Where an accessor's elements of `elementBytes` lie, refused unless every one is inside its buffer. */
  private layout(accessor: Json, index: number, elementBytes: number) {
    const count = this.int(accessor.count, `accessor ${index}'s count`);
    if (accessor.bufferView === undefined) throw damaged(this.name, `accessor ${index} has no data`);
    const viewIndex = this.int(accessor.bufferView, `accessor ${index}'s buffer view`);
    const bufferView = this.entry('bufferViews', viewIndex);
    const buffer = this.buffers[this.int(bufferView.buffer, `buffer view ${viewIndex}'s buffer`)];
    if (!buffer) throw damaged(this.name, `buffer view ${viewIndex} refers to a buffer it doesn't have`);
    const offset = this.int(bufferView.byteOffset ?? 0, `buffer view ${viewIndex}'s offset`);
    const length = this.int(bufferView.byteLength, `buffer view ${viewIndex}'s length`);
    if (offset + length > buffer.byteLength)
      throw damaged(this.name, `buffer view ${viewIndex} runs past the end of its buffer`);
    const stride = this.int(bufferView.byteStride ?? elementBytes, `buffer view ${viewIndex}'s stride`);
    const start = this.int(accessor.byteOffset ?? 0, `accessor ${index}'s offset`);
    if (stride < elementBytes || (count > 0 && start + (count - 1) * stride + elementBytes > length)) {
      throw damaged(this.name, `accessor ${index} runs past the end of its buffer`);
    }
    return { data: new DataView(buffer.buffer, buffer.byteOffset + offset, length), start, stride, count };
  }

  /** Buffer `i`'s bytes: the GLB's BIN chunk or a base64 `data:` URI. A URI naming anything else is refused. */
  private buffer(buffer: unknown, i: number, bin: Uint8Array | undefined): Uint8Array {
    const entry = isObject(buffer) ? buffer : {};
    const length = this.int(entry.byteLength, `buffer ${i}'s length`);
    const uri = entry.uri;
    let data = i === 0 && uri === undefined ? bin : undefined;
    if (typeof uri === 'string' && !uri.startsWith('data:')) {
      throw new ModelError(
        `${this.name} keeps its data in another file (${uri.slice(0, 80)}), and quail reads only the file it is ` +
          'given. Export the model as a single .glb file and open that.',
      );
    }
    if (typeof uri === 'string') {
      const comma = uri.indexOf(',');
      if (comma >= 0 && uri.slice(0, comma).endsWith(';base64')) data = Buffer.from(uri.slice(comma + 1), 'base64');
    }
    if (!data || data.byteLength < length) throw damaged(this.name, `buffer ${i} has less data than it says`);
    return data.subarray(0, length);
  }

  private entry(key: string, index: number): Json {
    const item = list(this.json[key])[index];
    if (!isObject(item)) throw damaged(this.name, `it refers to ${LABEL[key]} ${index}, which it doesn't have`);
    return item;
  }

  private int(value: unknown, what: string): number {
    if (Number.isSafeInteger(value) && (value as number) >= 0) return value as number;
    throw damaged(this.name, `${what} isn't a whole number`);
  }

  private numbers(value: unknown, length: number, what: string): number[] {
    if (Array.isArray(value) && value.length === length && value.every((v) => Number.isFinite(v))) return value;
    throw damaged(this.name, `${what} needs ${length} numbers`);
  }
}

/** Three corners a triangle from a primitive's vertex order: strips alternate winding, fans share the first vertex. */
function triangulate(mode: number, order: Uint32Array): Uint32Array {
  if (mode === 4) return order.subarray(0, order.length - (order.length % 3));
  const count = Math.max(0, order.length - 2);
  const corners = new Uint32Array(count * 3);
  for (let i = 0; i < count; i++) {
    const odd = i % 2;
    const triangle = mode === 5 ? [i, i + 1 + odd, i + 2 - odd] : [i + 1, i + 2, 0];
    for (let k = 0; k < 3; k++) corners[3 * i + k] = order[triangle[k]];
  }
  return corners;
}
