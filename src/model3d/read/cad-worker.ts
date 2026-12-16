/**
 * The worker thread that reads a STEP, IGES or BREP file through OpenCascade (occt-import-js, WebAssembly). Loading
 * the module and tessellating a large assembly takes seconds of synchronous work, so it runs here, off the engine's
 * main thread; cad.ts starts one worker per read and ends it when the read is done or aborted.
 *
 * It imports only Node built-ins and the package: under vitest Node runs this file as it is (type stripping), and
 * Node can't follow an extensionless import of quail's own modules. The build bundles it to dist/cad-worker.js.
 *
 * In: workerData `{ format, bytes, maxTriangles }`. Out: one message, a `CadReply`.
 */
import { createRequire } from 'node:module';
import { parentPort, workerData } from 'node:worker_threads';

/**
 * The worker's one reply: the mesh, its arrays transferred; or that OpenCascade found no part in the file; or how many
 * triangles it made when that is more than `maxTriangles`, so a part that large is never copied into one mesh.
 */
export type CadReply =
  | { ok: true; positions: Float32Array; triangles: Uint32Array; cadFace: Uint32Array; units?: string }
  | { ok: false; tooMany?: number };

/** One mesh of occt-import-js's result: a node of the assembly, its faces as ranges of its triangles. */
interface OcctMesh {
  attributes: { position: { array: ArrayLike<number> } };
  index: { array: ArrayLike<number> };
  brep_faces: { first: number; last: number }[];
}

interface OcctResult {
  success: boolean;
  meshes: OcctMesh[];
}

interface Occt {
  ReadFile(format: string, content: Uint8Array, params: { linearUnit: string } | null): OcctResult;
}

/** A unit occt-import-js can give lengths in (its `linearUnit` parameter), with the short name quail shows. */
interface Unit {
  occt: string;
  label: string;
}

const MILLIMETRE: Unit = { occt: 'millimeter', label: 'mm' };
const CENTIMETRE: Unit = { occt: 'centimeter', label: 'cm' };
const METRE: Unit = { occt: 'meter', label: 'm' };
const INCH: Unit = { occt: 'inch', label: 'in' };
const FOOT: Unit = { occt: 'foot', label: 'ft' };

const require = createRequire(import.meta.url);

/**
 * Reads the file into one mesh. OpenCascade converts STEP and IGES lengths to the unit it is asked for, millimetres
 * unless told otherwise, so the file's own unit is found first and asked for, and lengths come out as the file has
 * them. A unit occt-import-js can't give (microns, say) is converted to millimetres and named so. BREP has no unit.
 */
async function read(format: 'step' | 'iges' | 'brep', bytes: Uint8Array, maxTriangles: number): Promise<CadReply> {
  const occt = await loadOcct();
  const unit = format === 'brep' ? undefined : (fileUnit(format, bytes) ?? MILLIMETRE);
  const result = occt.ReadFile(format, bytes, unit ? { linearUnit: unit.occt } : null);
  if (!result.success || result.meshes.length === 0) return { ok: false };
  const triangles = result.meshes.reduce((n, m) => n + Math.floor(m.index.array.length / 3), 0);
  if (triangles > maxTriangles) return { ok: false, tooMany: triangles };
  return { ok: true, ...joinMeshes(result.meshes), ...(unit && { units: unit.label }) };
}

/**
 * Loads the WebAssembly module, its .wasm resolved as src/repo/repomap.ts resolves tree-sitter's. Its own messages ("Total
 * number of loaded entities") would land on the terminal, so they are dropped.
 */
async function loadOcct(): Promise<Occt> {
  const factory = require('occt-import-js') as (overrides: object) => Promise<Occt>;
  const wasm = require.resolve('occt-import-js/dist/occt-import-js.wasm');
  return factory({ locateFile: () => wasm, print: () => {}, printErr: () => {} });
}

/**
 * The result's meshes as one: positions and triangles appended in order, and per triangle the number of its CAD
 * face, counted across all meshes. Triangles a mesh lists in no face become one more face of that mesh.
 */
function joinMeshes(meshes: OcctMesh[]): { positions: Float32Array; triangles: Uint32Array; cadFace: Uint32Array } {
  const vertexCount = meshes.reduce((n, m) => n + Math.floor(m.attributes.position.array.length / 3), 0);
  const triangleCount = meshes.reduce((n, m) => n + Math.floor(m.index.array.length / 3), 0);
  const positions = new Float32Array(vertexCount * 3);
  const triangles = new Uint32Array(triangleCount * 3);
  const cadFace = new Uint32Array(triangleCount);
  let vertexBase = 0;
  let triangleBase = 0;
  let faceBase = 0;
  for (const mesh of meshes) {
    const meshVertices = Math.floor(mesh.attributes.position.array.length / 3);
    const meshTriangles = Math.floor(mesh.index.array.length / 3);
    for (let i = 0; i < meshVertices * 3; i++) positions[vertexBase * 3 + i] = mesh.attributes.position.array[i];
    for (let i = 0; i < meshTriangles * 3; i++) triangles[triangleBase * 3 + i] = mesh.index.array[i] + vertexBase;
    const faces = mesh.brep_faces.length;
    cadFace.fill(faceBase + faces, triangleBase, triangleBase + meshTriangles);
    mesh.brep_faces.forEach((face, f) => {
      const first = Math.max(0, face.first);
      const last = Math.min(meshTriangles - 1, face.last);
      if (last >= first) cadFace.fill(faceBase + f, triangleBase + first, triangleBase + last + 1);
    });
    const unlisted = cadFace.subarray(triangleBase, triangleBase + meshTriangles).includes(faceBase + faces);
    faceBase += faces + (unlisted ? 1 : 0);
    vertexBase += meshVertices;
    triangleBase += meshTriangles;
  }
  return { positions, triangles, cadFace };
}

/** The length unit a STEP or IGES file states, when it is one occt-import-js can give lengths in. */
function fileUnit(format: 'step' | 'iges', bytes: Uint8Array): Unit | undefined {
  return format === 'step' ? stepUnit(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)) : igesUnit(bytes);
}

/**
 * A STEP file's length unit: the first entity that is a LENGTH_UNIT, either an SI_UNIT of metres with an optional
 * prefix or a CONVERSION_BASED_UNIT named INCH or FOOT. Searched as bytes, so a 500 MB file isn't decoded whole.
 */
function stepUnit(bytes: Buffer): Unit | undefined {
  const at = bytes.indexOf('LENGTH_UNIT');
  if (at < 0) return undefined;
  const start = bytes.lastIndexOf(';', at) + 1;
  const end = bytes.indexOf(';', at);
  const entity = bytes.toString('latin1', start, end < 0 ? bytes.length : end).toUpperCase();
  const si = /SI_UNIT\s*\(\s*(?:\.(\w+)\.|\$)\s*,\s*\.METRE\.\s*\)/.exec(entity);
  if (si) return ({ MILLI: MILLIMETRE, CENTI: CENTIMETRE, '': METRE } as Record<string, Unit>)[si[1] ?? ''];
  const named = /CONVERSION_BASED_UNIT\s*\(\s*'([^']*)'/.exec(entity)?.[1].trim();
  if (named === 'INCH') return INCH;
  if (named === 'FOOT') return FOOT;
  return undefined;
}

/** IGES unit flags (global parameter 14) occt-import-js can give lengths in. */
const IGES_UNIT_FLAGS: Record<string, Unit> = { '1': INCH, '2': MILLIMETRE, '4': FOOT, '6': METRE, '10': CENTIMETRE };

/** IGES unit names (global parameter 15, read when the flag is 3) occt-import-js can give lengths in. */
const IGES_UNIT_NAMES: Record<string, Unit> = { IN: INCH, INCH, MM: MILLIMETRE, FT: FOOT, M: METRE, CM: CENTIMETRE };

/** An IGES file's length unit, from its global section's unit flag (parameter 14), or its unit name for flag 3. */
function igesUnit(bytes: Uint8Array): Unit | undefined {
  const fields = igesGlobalFields(bytes);
  const flag = fields[13]?.trim() || '1';
  if (flag === '3') return IGES_UNIT_NAMES[(fields[14] ?? '').trim().toUpperCase()];
  return Object.hasOwn(IGES_UNIT_FLAGS, flag) ? IGES_UNIT_FLAGS[flag] : undefined;
}

/**
 * The parameters of an IGES global section, Hollerith strings (`5Hquail`) unwrapped. The section is the lines marked
 * G in column 73, read from columns 1 to 72; its first two parameters may change the delimiters from `,` and `;`.
 */
function igesGlobalFields(bytes: Uint8Array): string[] {
  const head = Buffer.from(bytes.buffer, bytes.byteOffset, Math.min(bytes.byteLength, 64 * 1024)).toString('latin1');
  const text = head
    .split(/\r\n|\r|\n/)
    .filter((line) => line[72] === 'G')
    .map((line) => line.slice(0, 72))
    .join('');
  const fields: string[] = [];
  let delimiter = ',';
  let end = ';';
  let i = 0;
  while (i < text.length) {
    const hollerith = /^\s*(\d+)H/.exec(text.slice(i, i + 12));
    let value: string;
    if (hollerith) {
      const from = i + hollerith[0].length;
      value = text.slice(from, from + Number(hollerith[1]));
      i = from + value.length;
      while (i < text.length && text[i] !== delimiter && text[i] !== end) i++;
    } else {
      const from = i;
      while (i < text.length && text[i] !== delimiter && text[i] !== end) i++;
      value = text.slice(from, i);
    }
    fields.push(value);
    if (fields.length === 1 && value.length === 1) delimiter = value;
    if (fields.length === 2 && value.length === 1) end = value;
    if (text[i] === end) break;
    i++;
  }
  return fields;
}

// Last, so every constant above is initialised before the read starts.
if (parentPort) {
  const { format, bytes, maxTriangles } = workerData as {
    format: 'step' | 'iges' | 'brep';
    bytes: Uint8Array;
    maxTriangles: number;
  };
  const reply = await read(format, bytes, maxTriangles);
  const transfer = reply.ok
    ? [reply.positions, reply.triangles, reply.cadFace].map((a) => a.buffer as ArrayBuffer)
    : [];
  parentPort.postMessage(reply, transfer);
}
