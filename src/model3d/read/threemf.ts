import { checkTriangleCount, EXPORT_AGAIN, type Mesh, ModelError } from '../mesh';
import {
  type Affine,
  checkTotals,
  checkVertexCount,
  compose,
  excerpt,
  IDENTITY,
  MeshAssembly,
  type Totals,
} from './assemble';
import { type Tag, tags } from './xml';
import { MAX_ENTRY_BYTES, readZipEntry, type ZipEntry, zipEntries } from './zip';

const MODEL_RELATIONSHIP = 'http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel';
const CORE_NAMESPACE = 'http://schemas.microsoft.com/3dmanufacturing/core/2015/02';
const PRODUCTION_NAMESPACE = 'http://schemas.microsoft.com/3dmanufacturing/production/2015/06';
const DEFAULT_MODEL_PART = '3D/3dmodel.model';
/** 3MF's `unit` values, with the short name quail shows and the words a refusal uses. */
const UNITS = new Map([
  ['micron', { label: 'µm', words: 'microns' }],
  ['millimeter', { label: 'mm', words: 'millimetres' }],
  ['centimeter', { label: 'cm', words: 'centimetres' }],
  ['inch', { label: 'in', words: 'inches' }],
  ['foot', { label: 'ft', words: 'feet' }],
  ['meter', { label: 'm', words: 'metres' }],
]);
/**
 * The most model parts one package may name besides its root. Bambu Studio writes one part per object, and a build
 * plate holds tens of objects; 10,000 leaves a wide margin while keeping the parts list, and the work spent on it, small.
 * The zip directory itself holds at most 65,535 entries (ZIP64 is refused), which bounds the entry map below.
 */
const MAX_PARTS = 10_000;
/** How deep components may nest. The specification sets no limit; real assemblies nest a few levels. */
const MAX_DEPTH = 32;
/**
 * The most bytes all the model parts of one package may inflate to together: the same 500 MB as one entry. However
 * many parts the model is split over (Bambu Studio writes one per object), together they hold at most MAX_TRIANGLES
 * triangles, so the 100 bytes a triangle behind MAX_ENTRY_BYTES bounds them together as it bounds one part.
 */
export const MAX_PACKAGE_BYTES = MAX_ENTRY_BYTES;

/** Where an object is placed: its part (a path in the package, normalised), its id there, and the transform. */
interface Placement {
  part: string;
  id: string;
  map: Affine;
}
/** A list of numbers that grows by doubling a typed array, so a large mesh costs 4 bytes a number, not 8 or more. */
class Growable<A extends Float32Array | Uint32Array> {
  length = 0;
  constructor(private array: A) {}

  push(value: number): void {
    if (this.length === this.array.length) {
      const bigger = new (this.array.constructor as new (length: number) => A)(this.array.length * 2);
      bigger.set(this.array);
      this.array = bigger;
    }
    this.array[this.length++] = value;
  }

  get values(): A {
    return this.array.subarray(0, this.length) as A;
  }
}
interface ModelObject {
  hasMesh: boolean;
  vertices: Growable<Float32Array>;
  triangles: Growable<Uint32Array>;
  components: Placement[];
}
/** One parsed model part. */
export interface ModelPart {
  unit: { label: string; words: string };
  objects: Map<string, ModelObject>;
  /** The build's items, or undefined when the part has no `<build>`. */
  build?: Placement[];
  /** The other parts this one's `p:path` attributes name, normalised. */
  references: Set<string>;
}
/** What parsing a part needs to know: the package's name, where the part is, and the counts shared by all parts. */
export interface PartContext {
  name: string;
  path: string;
  /** The root part's path, or undefined while the root part itself is parsed. */
  root?: string;
  /** Vertices and triangles read so far across every part, checked against the limits as each is read. */
  counts: { vertices: number; triangles: number };
}

function damaged(name: string, detail: string): ModelError {
  return new ModelError(`${name} isn't a valid 3MF file: ${detail}. ${EXPORT_AGAIN}`);
}

/**
 * Reads a 3MF package: the root model part its `_rels/.rels` names (or `3D/3dmodel.model`), and the parts the root
 * names through the production extension's `p:path` (Bambu Studio and OrcaSlicer keep each object in its own part),
 * read from the same archive only. Mesh objects are placed through components and build items, in the root's unit.
 * Only geometry is read: materials, slices, beam lattices and the rest of the production extension are ignored.
 */
export function readThreeMf(bytes: Uint8Array, name: string): Mesh {
  // Built once, so each lookup below is O(1). Names that differ only in case are one OPC part: the first in
  // directory order is kept, the others are never read.
  const byKey = new Map<string, ZipEntry>();
  for (const entry of zipEntries(bytes, name)) if (!byKey.has(key(entry.name))) byKey.set(key(entry.name), entry);
  const rels = byKey.get('_rels/.rels');
  const relsText = rels && decode(bytes, rels, name);
  const rootPath = (relsText && modelPartPath(relsText, name)) ?? DEFAULT_MODEL_PART;
  const rootEntry = byKey.get(key(rootPath));
  if (!rootEntry) throw damaged(name, `it has no 3D model part ("${excerpt(rootPath)}")`);
  const counts = { vertices: 0, triangles: 0 };
  const root = parseModelPart(decode(bytes, rootEntry, name), { name, path: rootPath, counts });
  // Each reference resolves to its entry, so spellings of one part (case, percent-encoding) are one part, read and
  // charged against the budget once.
  const wanted = new Map<string, { path: string; entry: ZipEntry }>();
  for (const path of root.references) {
    if (key(path) === key(rootPath) || wanted.has(key(path))) continue;
    const entry = byKey.get(key(path));
    if (!entry) throw damaged(name, `it names the model part "${excerpt(path)}", which the package doesn't have`);
    if (wanted.size >= MAX_PARTS) {
      throw new ModelError(
        `${name} names more than ${MAX_PARTS.toLocaleString('en-US')} model parts, more than quail opens. ` +
          'Simplify the model and open it again.',
      );
    }
    wanted.set(key(path), { path, entry });
  }
  // Every part is known once the root is read, so the budget is checked before any other part is inflated.
  const declared = [...wanted.values()].reduce((sum, { entry }) => sum + entry.size, rootEntry.size);
  if (declared > MAX_PACKAGE_BYTES) {
    throw new ModelError(
      `${name}'s model parts come to ${declared.toLocaleString('en-US')} bytes, and quail reads packages of up to ` +
        `${MAX_PACKAGE_BYTES.toLocaleString('en-US')} bytes of model. Simplify the model and open it again.`,
    );
  }
  const parts = new Map([[key(rootPath), root]]);
  for (const [partKey, { path, entry }] of wanted) {
    const part = parseModelPart(decode(bytes, entry, name), { name, path, root: rootPath, counts });
    if (part.unit !== root.unit) {
      throw damaged(
        name,
        `its part "${excerpt(path)}" is in ${part.unit.words} and its root model in ${root.unit.words}`,
      );
    }
    parts.set(partKey, part);
  }
  return assemble(parts, key(rootPath), name);
}

/** How parts are looked up: zip entries are matched without regard to case, as OPC part names are. */
const key = (path: string) => path.toLowerCase();

/** An entry's text, refused when it is UTF-16 (by its byte order mark), as 3MF parts are UTF-8. */
function decode(bytes: Uint8Array, entry: ZipEntry, name: string): string {
  const data = readZipEntry(bytes, entry, name);
  if ((data[0] === 0xff && data[1] === 0xfe) || (data[0] === 0xfe && data[1] === 0xff)) {
    throw damaged(name, `its part ${excerpt(entry.name)} is UTF-16 text, and 3MF parts are UTF-8`);
  }
  return new TextDecoder().decode(data);
}

/** The model part's path in the zip, from the package relationship of the 3D model type. */
function modelPartPath(rels: string, name: string): string | undefined {
  for (const tag of tags(rels, (detail) => damaged(name, detail))) {
    if (tag.attributes.get('Type') === MODEL_RELATIONSHIP) return tag.attributes.get('Target')?.replace(/^\//, '');
  }
  return undefined;
}

/**
 * A `p:path` value as a path in the zip: it must be absolute (start with `/`), is percent-decoded, and may hold no
 * empty, `.` or `..` segment and no backslash, so it can only name an entry of this archive.
 */
function partPath(value: string, name: string): string {
  const refuse = () => damaged(name, `it names the model part "${excerpt(value)}", which isn't a path in the package`);
  if (!value.startsWith('/')) throw refuse();
  let path: string;
  try {
    path = decodeURIComponent(value.slice(1));
  } catch {
    throw refuse();
  }
  if (path.includes('\\') || path.split('/').some((s) => s === '' || s === '.' || s === '..')) throw refuse();
  return path;
}

/**
 * Parses one model part. Vertices and triangles are counted against the limits as they are read, across all parts
 * through `context.counts`, so a part that inflates to millions of them is refused before it is all held. Exported
 * for tests.
 */
export function parseModelPart(xml: string, context: PartContext): ModelPart {
  const { name } = context;
  let part: ModelPart | undefined;
  const prefixes = new Map<string, string>();
  let object: ModelObject | undefined;
  let inBuild = false;
  /** The name without its prefix when it is in `namespace` (by default the core one); otherwise undefined. */
  const local = (qualified: string, namespace = CORE_NAMESPACE) => {
    const colon = qualified.indexOf(':');
    const declared = prefixes.get(colon < 0 ? '' : qualified.slice(0, colon));
    if (colon < 0 && declared === undefined && namespace === CORE_NAMESPACE) return qualified;
    return declared === namespace ? qualified.slice(colon + 1) : undefined;
  };
  const placement = (tag: Tag): Placement => {
    const path = [...tag.attributes].find(([attribute]) => local(attribute, PRODUCTION_NAMESPACE) === 'path')?.[1];
    if (path !== undefined && context.root !== undefined) {
      throw damaged(name, `its part "${excerpt(context.path)}" names another part, which only the root model may do`);
    }
    const target = path === undefined ? context.path : partPath(path, name);
    if (path !== undefined) part?.references.add(target);
    return { part: target, id: tag.attributes.get('objectid') ?? '', map: transform(tag, name) };
  };
  for (const tag of tags(xml, (detail) => damaged(name, detail))) {
    if (!part) {
      if (tag.closing || tag.name.replace(/^.*:/, '') !== 'model') throw damaged(name, 'its model part has no <model>');
      for (const [attribute, value] of tag.attributes) {
        if (attribute === 'xmlns') prefixes.set('', value);
        else if (attribute.startsWith('xmlns:')) prefixes.set(attribute.slice(6), value);
      }
      const unit = UNITS.get(tag.attributes.get('unit') ?? 'millimeter');
      if (!unit) throw damaged(name, `its unit "${excerpt(tag.attributes.get('unit') ?? '')}" isn't one 3MF defines`);
      part = { unit, objects: new Map(), references: new Set() };
      continue;
    }
    const element = local(tag.name);
    if (tag.closing) {
      if (element === 'object') object = undefined;
      if (element === 'build') inBuild = false;
      continue;
    }
    if (element === 'object') {
      object = {
        hasMesh: false,
        vertices: new Growable(new Float32Array(48)),
        triangles: new Growable(new Uint32Array(48)),
        components: [],
      };
      part.objects.set(tag.attributes.get('id') ?? '', object);
      if (tag.empty) object = undefined;
    } else if (element === 'mesh' && object) object.hasMesh = true;
    else if (element === 'vertex' && object) {
      checkVertexCount(++context.counts.vertices, name);
      for (const axis of ['x', 'y', 'z']) object.vertices.push(coordinate(tag, axis, name));
    } else if (element === 'triangle' && object) {
      checkTriangleCount(++context.counts.triangles, name);
      for (const corner of ['v1', 'v2', 'v3']) object.triangles.push(vertexNumber(tag, corner, name));
    } else if (element === 'component' && object) object.components.push(placement(tag));
    else if (element === 'build') {
      part.build = [];
      inBuild = !tag.empty;
    } else if (element === 'item' && inBuild) part.build?.push(placement(tag));
  }
  if (!part) throw damaged(name, 'its model part has no <model>');
  return part;
}

/**
 * The root's build items placed through their components; with no build, every mesh object of the root where it
 * stands. Everything is counted first, once per object and multiplied through components and items, and refused past
 * the limits before any vertex is copied.
 */
function assemble(parts: Map<string, ModelPart>, rootKey: string, name: string): Mesh {
  const root = parts.get(rootKey) as ModelPart;
  const objectOf = ({ part, id }: Placement) => {
    const object = parts.get(key(part))?.objects.get(id);
    if (!object) throw damaged(name, `it refers to object ${excerpt(id)}, which it doesn't have`);
    return object;
  };
  const measured = new Map<ModelObject, Totals & { height: number }>();
  const onPath = new Set<ModelObject>();
  const measure = (placement: Placement, depth: number): Totals & { height: number } => {
    const object = objectOf(placement);
    if (onPath.has(object))
      throw damaged(name, `object ${excerpt(placement.id)} contains itself through its components`);
    if (depth > MAX_DEPTH) throw damaged(name, `its components nest more than ${MAX_DEPTH} deep`);
    let totals = measured.get(object);
    if (!totals) {
      const drawn = object.triangles.length > 0;
      totals = {
        vertices: drawn ? object.vertices.length / 3 : 0,
        triangles: object.triangles.length / 3,
        placements: 1,
        height: 1,
      };
      onPath.add(object);
      for (const component of object.components) {
        const inner = measure(component, depth + 1);
        totals.vertices += inner.vertices;
        totals.triangles += inner.triangles;
        totals.placements += inner.placements;
        totals.height = Math.max(totals.height, inner.height + 1);
      }
      onPath.delete(object);
      measured.set(object, totals);
    }
    if (depth + totals.height - 1 > MAX_DEPTH) throw damaged(name, `its components nest more than ${MAX_DEPTH} deep`);
    return totals;
  };
  const items =
    root.build ?? [...root.objects].filter(([, o]) => o.hasMesh).map(([id]) => ({ part: rootKey, id, map: IDENTITY }));
  const sum: Totals = { vertices: 0, triangles: 0, placements: 0 };
  for (const item of items) {
    const totals = measure(item, 1);
    sum.vertices += totals.vertices;
    sum.triangles += totals.triangles;
    sum.placements += totals.placements;
  }
  checkTotals(sum, name);

  const assembly = new MeshAssembly(name);
  const place = (object: ModelObject, map: Affine) => {
    if (object.triangles.length > 0) assembly.add(object.vertices.values, object.triangles.values, map);
    for (const component of object.components) place(objectOf(component), compose(map, component.map));
  };
  for (const item of items) place(objectOf(item), item.map);
  return assembly.mesh(root.unit.label);
}

/**
 * A component's or build item's transform. It is twelve numbers m00 m01 m02 m10 … m32, the 3MF core specification's
 * row-major 3×4 matrix for row vectors: x' = x·m00 + y·m10 + z·m20 + m30.
 */
function transform(tag: Tag, name: string): Affine {
  const text = tag.attributes.get('transform');
  if (text === undefined) return IDENTITY;
  const m = text.trim().split(/\s+/).map(Number);
  if (m.length !== 12 || !m.every(Number.isFinite)) {
    throw damaged(name, `the transform "${excerpt(text)}" isn't twelve numbers`);
  }
  return [m[0], m[3], m[6], m[9], m[1], m[4], m[7], m[10], m[2], m[5], m[8], m[11]];
}

function coordinate(tag: Tag, axis: string, name: string): number {
  const text = tag.attributes.get(axis) ?? '';
  const value = text.trim() === '' ? Number.NaN : Number(text);
  if (!Number.isFinite(value)) {
    throw damaged(name, `a vertex has ${axis}="${excerpt(text)}", which isn't a finite number`);
  }
  return value;
}

function vertexNumber(tag: Tag, corner: string, name: string): number {
  const text = tag.attributes.get(corner) ?? '';
  // Past 2^32 - 1 it would wrap in the Uint32Array the triangles are kept in, and could land on a real vertex.
  if (!/^\s*\d+\s*$/.test(text) || Number(text) > 0xffffffff) {
    throw damaged(name, `a triangle has ${corner}="${excerpt(text)}", which isn't a vertex number`);
  }
  return Number(text);
}
