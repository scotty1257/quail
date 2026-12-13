import { type Mesh, ModelError } from '../mesh';
import { type Affine, checkTotals, compose, excerpt, MeshAssembly, type Totals } from './assemble';
import { damaged, isObject, type Json, list, readContainer } from './glb';

const FLOAT = 5126;
/** The componentTypes indices may have (unsigned byte, short, int), and the bytes each takes. */
const INDEX_TYPES = [5121, 5123, 5125];
const INDEX_BYTES = [1, 2, 4];
const COMPRESSION = ['KHR_draco_mesh_compression', 'EXT_meshopt_compression', 'KHR_meshopt_compression'];
/**
 * Required extensions quail can ignore because they can't change triangle geometry: materials (any
 * `KHR_materials_*`), textures, lights, metadata and animation targets (animations are ignored). The glTF
 * specification says a reader must refuse a required extension it doesn't know; every other one is refused by name.
 */
const IGNORABLE_EXTENSIONS = [
  'KHR_texture_transform',
  'KHR_texture_basisu',
  'EXT_texture_webp',
  'EXT_texture_avif',
  'MSFT_texture_dds',
  'KHR_lights_punctual',
  'EXT_lights_image_based',
  'KHR_xmp_json_ld',
  'KHR_animation_pointer',
];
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

/** Where an accessor's elements lie in its buffer, each one checked to be inside it. */
interface Layout {
  data: DataView;
  start: number;
  stride: number;
  count: number;
}
/** A primitive quail draws: its mode (4, 5 or 6), its positions, and its indices with their size when it has them. */
interface Shape {
  mode: number;
  vertices: Layout;
  indices?: Layout & { bytes: number };
}

/**
 * Reads glTF 2.0, a binary .glb or a .gltf whose buffers are embedded as base64 `data:` URIs (see glb.ts). The
 * default scene's node tree (every root node when there is no scene) places each mesh; triangles, strips and fans are
 * read, points and lines skipped; materials, textures, animations, skins and cameras are ignored. Sparse accessors,
 * compression and required extensions that could change the shape are refused in words.
 */
export function readGltf(bytes: Uint8Array, name: string): Mesh {
  const { json, buffers } = readContainer(bytes, name);
  for (const extension of list(json.extensionsRequired)) {
    if (typeof extension !== 'string') throw damaged(name, 'its extensionsRequired lists something that is not a name');
    checkExtension(extension, name);
  }
  return new Gltf(json, buffers, name).mesh();
}

const INSTANCING = 'EXT_mesh_gpu_instancing';

/** The refusal of GPU instancing, required or not: it places copies of a mesh that a reader ignoring it would drop. */
function instancingRefusal(name: string): ModelError {
  return new ModelError(
    `${name} places copies of a mesh with ${INSTANCING}, which quail doesn't read. ` +
      'Export it again with instances applied (realized as separate meshes).',
  );
}

function checkExtension(extension: string, name: string): void {
  if (extension.startsWith('KHR_materials_') || IGNORABLE_EXTENSIONS.includes(extension)) return;
  if (extension === INSTANCING) throw instancingRefusal(name);
  if (COMPRESSION.includes(extension)) {
    throw new ModelError(
      `${name} is compressed with ${extension}, which quail doesn't read. Export it again without compression.`,
    );
  }
  throw new ModelError(
    `${name} needs the glTF extension ${excerpt(extension)}, which quail doesn't read and which may change its ` +
      'shape. Export it again without that extension.',
  );
}

/** One glTF document: every number taken from it is checked before it indexes a buffer or sizes an array. */
class Gltf {
  private readonly shapes = new Map<number, Shape[]>();

  constructor(
    private readonly json: Json,
    private readonly buffers: Uint8Array[],
    private readonly name: string,
  ) {}

  /** Counts every placed primitive first and refuses past the limits, then copies them into one mesh. */
  mesh(): Mesh {
    const placed = this.placedMeshes();
    const totals: Totals = { vertices: 0, triangles: 0, placements: 0 };
    for (const { mesh } of placed) {
      for (const shape of this.meshShapes(mesh)) {
        totals.vertices += shape.vertices.count;
        totals.triangles += triangleCount(shape);
        totals.placements++;
      }
    }
    checkTotals(totals, this.name);
    const assembly = new MeshAssembly(this.name);
    for (const { mesh, map } of placed) {
      for (const shape of this.meshShapes(mesh)) assembly.add(points(shape.vertices), triangulate(shape), map);
    }
    return assembly.mesh('m');
  }

  /** Each node's mesh with its placement, walking the node tree with a stack; a node reached twice is refused. */
  private placedMeshes(): { mesh: number; map: Affine }[] {
    const nodes = list(this.json.nodes);
    const seen = new Uint8Array(nodes.length);
    const placed: { mesh: number; map: Affine }[] = [];
    const stack = this.roots(nodes).map((node) => ({ node, parent: Y_UP_TO_Z_UP }));
    for (let next = stack.pop(); next; next = stack.pop()) {
      const node = this.entry('nodes', next.node);
      if (isObject(node.extensions) && node.extensions[INSTANCING] !== undefined) throw instancingRefusal(this.name);
      // Nodes form trees: a node reached twice is a cycle or shared, and walking it again could repeat without end.
      if (seen[next.node]) throw damaged(this.name, `node ${next.node} appears in its node tree more than once`);
      seen[next.node] = 1;
      const map = compose(next.parent, this.placement(node, next.node));
      if (node.mesh !== undefined) placed.push({ mesh: this.int(node.mesh, 'a node mesh'), map });
      for (const child of list(node.children).toReversed())
        stack.push({ node: this.int(child, 'a child'), parent: map });
    }
    return placed;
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

  /** A mesh's drawable primitives, checked once and remembered, however many nodes place the mesh. */
  private meshShapes(index: number): Shape[] {
    let shapes = this.shapes.get(index);
    if (!shapes) {
      shapes = [];
      for (const primitive of list(this.entry('meshes', index).primitives)) {
        const shape = this.shape(isObject(primitive) ? primitive : {});
        if (shape) shapes.push(shape);
      }
      this.shapes.set(index, shapes);
    }
    return shapes;
  }

  /** A primitive's layout: triangles (mode 4, the default), strips (5) and fans (6); undefined for points and lines. */
  private shape(primitive: Json): Shape | undefined {
    const mode = this.int(primitive.mode ?? 4, 'a primitive mode');
    if (mode > 6) throw damaged(this.name, `a primitive has mode ${mode}, and glTF modes run from 0 to 6`);
    if (mode < 4) return undefined;
    const attributes = isObject(primitive.attributes) ? primitive.attributes : {};
    if (attributes.POSITION === undefined) throw damaged(this.name, 'a primitive has no POSITION attribute');
    const positionIndex = this.int(attributes.POSITION, 'a POSITION attribute');
    const position = this.accessor(positionIndex);
    if (position.type === undefined || position.componentType === undefined) {
      throw damaged(this.name, `accessor ${positionIndex} has no type or component type`);
    }
    if (position.type !== 'VEC3' || position.componentType !== FLOAT) {
      throw new ModelError(
        `${this.name} stores its positions as other than 32-bit float triples, which quail doesn't read. ` +
          'Export it again without quantization or compression.',
      );
    }
    const shape: Shape = { mode, vertices: this.layout(position, positionIndex, 12) };
    if (primitive.indices === undefined) return shape;
    const index = this.int(primitive.indices, 'indices');
    const accessor = this.accessor(index);
    const bytes = INDEX_BYTES[INDEX_TYPES.indexOf(accessor.componentType as number)];
    if (accessor.type !== 'SCALAR' || !bytes) throw damaged(this.name, `accessor ${index} can't hold indices`);
    return { ...shape, indices: { ...this.layout(accessor, index, bytes), bytes } };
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
  private layout(accessor: Json, index: number, elementBytes: number): Layout {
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

function triangleCount({ mode, vertices, indices }: Shape): number {
  const corners = (indices ?? vertices).count;
  return mode === 4 ? Math.floor(corners / 3) : Math.max(0, corners - 2);
}

/** The xyz of each element of a float VEC3 layout. */
function points({ data, start, stride, count }: Layout): Float32Array {
  const out = new Float32Array(count * 3);
  for (let i = 0; i < out.length; i++) out[i] = data.getFloat32(start + Math.floor(i / 3) * stride + 4 * (i % 3), true);
  return out;
}

/** Three corners a triangle from a shape: strips alternate winding, fans share the first vertex. */
function triangulate(shape: Shape): Uint32Array {
  const order = shape.indices
    ? indexValues(shape.indices)
    : Uint32Array.from({ length: shape.vertices.count }, (_, i) => i);
  if (shape.mode === 4) return order.subarray(0, order.length - (order.length % 3));
  const corners = new Uint32Array(triangleCount(shape) * 3);
  for (let i = 0; i < corners.length / 3; i++) {
    const odd = i % 2;
    const triangle = shape.mode === 5 ? [i, i + 1 + odd, i + 2 - odd] : [i + 1, i + 2, 0];
    for (let k = 0; k < 3; k++) corners[3 * i + k] = order[triangle[k]];
  }
  return corners;
}

function indexValues({ data, start, stride, count, bytes }: Layout & { bytes: number }): Uint32Array {
  const read = bytes === 1 ? data.getUint8 : bytes === 2 ? data.getUint16 : data.getUint32;
  return Uint32Array.from({ length: count }, (_, i) => read.call(data, start + i * stride, true));
}
