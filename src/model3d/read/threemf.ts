import { checkTriangleCount, EXPORT_AGAIN, type Mesh, ModelError } from '../mesh';
import { type Affine, compose, IDENTITY, MeshAssembly } from './assemble';
import { readZipEntry, zipEntries } from './zip';

const MODEL_RELATIONSHIP = 'http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel';
const CORE_NAMESPACE = 'http://schemas.microsoft.com/3dmanufacturing/core/2015/02';
const DEFAULT_MODEL_PART = '3D/3dmodel.model';
/** 3MF's `unit` values, with the short name quail shows. */
const UNITS = new Map([
  ['micron', 'µm'],
  ['millimeter', 'mm'],
  ['centimeter', 'cm'],
  ['inch', 'in'],
  ['foot', 'ft'],
  ['meter', 'm'],
]);
/** How deep components may nest. The specification sets no limit; real assemblies nest a few levels. */
const MAX_DEPTH = 32;
const ENTITIES: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };

interface Placement {
  id: string;
  map: Affine;
}
interface ModelObject {
  hasMesh: boolean;
  vertices: number[];
  triangles: number[];
  components: Placement[];
}
interface Model {
  unit: string;
  objects: Map<string, ModelObject>;
  /** The build's items, or undefined when the model has no `<build>`. */
  build?: Placement[];
}

function damaged(name: string, detail: string): ModelError {
  return new ModelError(`${name} isn't a valid 3MF file: ${detail}. ${EXPORT_AGAIN}`);
}

/**
 * Reads a 3MF package: the model part its `_rels/.rels` names (or `3D/3dmodel.model`), its mesh objects placed
 * through components and build items, in the model's unit. Only the core specification is read: materials,
 * production, slice and beam-lattice extensions are ignored, and a model kept in another part (production's
 * `p:path`) is refused in words.
 */
export function readThreeMf(bytes: Uint8Array, name: string): Mesh {
  const entries = zipEntries(bytes, name);
  const text = (path: string) => {
    const entry = entries.find((e) => e.name.toLowerCase() === path.toLowerCase());
    return entry && new TextDecoder().decode(readZipEntry(bytes, entry, name));
  };
  const rels = text('_rels/.rels');
  const path = (rels && modelPartPath(rels, name)) ?? DEFAULT_MODEL_PART;
  const xml = text(path);
  if (xml === undefined) throw damaged(name, `it has no 3D model part (${path})`);
  return assemble(parseModel(xml, name), name);
}

/** The model part's path in the zip, from the package relationship of the 3D model type. */
function modelPartPath(rels: string, name: string): string | undefined {
  for (const tag of tags(rels, name)) {
    if (tag.attributes.get('Type') === MODEL_RELATIONSHIP) return tag.attributes.get('Target')?.replace(/^\//, '');
  }
  return undefined;
}

function parseModel(xml: string, name: string): Model {
  let model: Model | undefined;
  const prefixes = new Map<string, string>();
  let object: ModelObject | undefined;
  let inBuild = false;
  let triangles = 0;
  /** The element's name without its prefix when it is in the core namespace; extensions' elements are undefined. */
  const core = (tag: Tag) => {
    const colon = tag.name.indexOf(':');
    const namespace = colon < 0 ? prefixes.get('') : prefixes.get(tag.name.slice(0, colon));
    if (colon < 0 && namespace === undefined) return tag.name;
    return namespace === CORE_NAMESPACE ? tag.name.slice(colon + 1) : undefined;
  };
  for (const tag of tags(xml, name)) {
    if (!model) {
      if (tag.closing || tag.name.replace(/^.*:/, '') !== 'model') throw damaged(name, 'its model part has no <model>');
      for (const [key, value] of tag.attributes) {
        if (key === 'xmlns') prefixes.set('', value);
        else if (key.startsWith('xmlns:')) prefixes.set(key.slice(6), value);
      }
      const unit = UNITS.get(tag.attributes.get('unit') ?? 'millimeter');
      if (!unit) throw damaged(name, `its unit "${tag.attributes.get('unit')}" isn't one 3MF defines`);
      model = { unit, objects: new Map() };
      continue;
    }
    const element = core(tag);
    if (tag.closing) {
      if (element === 'object') object = undefined;
      if (element === 'build') inBuild = false;
      continue;
    }
    if (element === 'object') {
      const id = tag.attributes.get('id') ?? '';
      object = { hasMesh: false, vertices: [], triangles: [], components: [] };
      model.objects.set(id, object);
      if (tag.empty) object = undefined;
    } else if (element === 'mesh' && object) object.hasMesh = true;
    else if (element === 'vertex' && object) {
      for (const axis of ['x', 'y', 'z']) object.vertices.push(coordinate(tag, axis, name));
    } else if (element === 'triangle' && object) {
      for (const corner of ['v1', 'v2', 'v3']) object.triangles.push(vertexNumber(tag, corner, name));
      checkTriangleCount(++triangles, name);
    } else if (element === 'component' && object) object.components.push(placement(tag, name));
    else if (element === 'build') {
      model.build = [];
      inBuild = !tag.empty;
    } else if (element === 'item' && inBuild) model.build?.push(placement(tag, name));
  }
  if (!model) throw damaged(name, 'its model part has no <model>');
  return model;
}

/** Every build item's object placed, through its components; with no build, every mesh object where it stands. */
function assemble(model: Model, name: string): Mesh {
  const assembly = new MeshAssembly(name);
  const onPath = new Set<string>();
  const place = ({ id, map }: Placement, depth: number) => {
    const object = model.objects.get(id);
    if (!object) throw damaged(name, `it refers to object ${id}, which it doesn't have`);
    if (onPath.has(id)) throw damaged(name, `object ${id} contains itself through its components`);
    if (depth > MAX_DEPTH) throw damaged(name, `its components nest more than ${MAX_DEPTH} deep`);
    assembly.place();
    if (object.triangles.length > 0) assembly.add(object.vertices, object.triangles, map);
    onPath.add(id);
    for (const component of object.components) place({ id: component.id, map: compose(map, component.map) }, depth + 1);
    onPath.delete(id);
  };
  const items = model.build ?? [...model.objects].filter(([, o]) => o.hasMesh).map(([id]) => ({ id, map: IDENTITY }));
  for (const item of items) place(item, 1);
  return assembly.mesh(model.unit);
}

/**
 * A component's or build item's object and placement. `transform` is twelve numbers m00 m01 m02 m10 … m32, the
 * 3MF core specification's row-major 3×4 matrix for row vectors: x' = x·m00 + y·m10 + z·m20 + m30. A `p:path`
 * (production extension) puts the object in another model part, which quail doesn't read.
 */
function placement(tag: Tag, name: string): Placement {
  for (const [key, value] of tag.attributes) {
    if (key.endsWith(':path')) {
      throw new ModelError(
        `${name} keeps part of its model in another file inside the package (${value}), which quail doesn't read. ` +
          'Export it again with the whole model in one part.',
      );
    }
  }
  const id = tag.attributes.get('objectid') ?? '';
  const transform = tag.attributes.get('transform');
  if (transform === undefined) return { id, map: IDENTITY };
  const m = transform.trim().split(/\s+/).map(Number);
  if (m.length !== 12 || !m.every(Number.isFinite))
    throw damaged(name, `the transform "${transform}" isn't twelve numbers`);
  return { id, map: [m[0], m[3], m[6], m[9], m[1], m[4], m[7], m[10], m[2], m[5], m[8], m[11]] };
}

function coordinate(tag: Tag, axis: string, name: string): number {
  const text = tag.attributes.get(axis) ?? '';
  const value = text.trim() === '' ? Number.NaN : Number(text);
  if (!Number.isFinite(value)) throw damaged(name, `a vertex has ${axis}="${text}", which isn't a finite number`);
  return value;
}

function vertexNumber(tag: Tag, corner: string, name: string): number {
  const text = tag.attributes.get(corner) ?? '';
  if (!/^\s*\d+\s*$/.test(text)) throw damaged(name, `a triangle has ${corner}="${text}", which isn't a vertex number`);
  return Number(text);
}

interface Tag {
  name: string;
  closing: boolean;
  empty: boolean;
  attributes: Map<string, string>;
}

/**
 * The tags of an XML document in order, each with its attributes (the five predefined entities decoded, nothing
 * else expanded). Text, comments, processing instructions and CDATA are skipped; a DOCTYPE is refused, so no DTD is
 * ever read. Every step moves forward through the text, so it ends on any input.
 */
function* tags(xml: string, name: string): Generator<Tag> {
  const truncated = () => damaged(name, 'its XML ends in the middle of a tag, so it is probably truncated');
  const skipTo = (marker: string, from: number) => {
    const end = xml.indexOf(marker, from);
    if (end < 0) throw truncated();
    return end + marker.length;
  };
  const isSpace = (at: number) => {
    const c = xml.charCodeAt(at);
    return c === 32 || c === 10 || c === 13 || c === 9;
  };
  let at = 0;
  for (let open = xml.indexOf('<'); open >= 0; open = xml.indexOf('<', at)) {
    if (xml.startsWith('<!--', open)) at = skipTo('-->', open + 4);
    else if (xml.startsWith('<?', open)) at = skipTo('?>', open + 2);
    else if (xml.startsWith('<![CDATA[', open)) at = skipTo(']]>', open + 9);
    else if (xml.startsWith('<!', open)) throw damaged(name, 'it has a DOCTYPE, which a 3MF model never has');
    else {
      let i = open + 1;
      const closing = xml[i] === '/';
      if (closing) i++;
      const nameStart = i;
      while (i < xml.length && !isSpace(i) && xml[i] !== '>' && xml[i] !== '/') i++;
      const tag: Tag = { name: xml.slice(nameStart, i), closing, empty: false, attributes: new Map() };
      if (!tag.name) throw damaged(name, 'its XML has a "<" that starts no tag');
      for (;;) {
        while (isSpace(i)) i++;
        if (i >= xml.length) throw truncated();
        if (xml[i] === '>' || xml.startsWith('/>', i)) {
          tag.empty = xml[i] === '/';
          i += tag.empty ? 2 : 1;
          break;
        }
        const keyStart = i;
        while (i < xml.length && !isSpace(i) && !'=<>/'.includes(xml[i])) i++;
        const key = xml.slice(keyStart, i);
        while (isSpace(i)) i++;
        if (!key || xml[i] !== '=') throw damaged(name, `its XML has a malformed <${tag.name}> tag`);
        i++;
        while (isSpace(i)) i++;
        const quote = xml[i];
        if (quote !== '"' && quote !== "'") throw damaged(name, `its XML has a malformed <${tag.name}> tag`);
        const close = xml.indexOf(quote, i + 1);
        if (close < 0) throw truncated();
        tag.attributes.set(
          key,
          xml.slice(i + 1, close).replace(/&(lt|gt|amp|quot|apos);/g, (_, e) => ENTITIES[e]),
        );
        i = close + 1;
      }
      at = i;
      yield tag;
    }
  }
}
