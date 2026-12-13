import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32, deflateRawSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EXPORT_AGAIN, type Mesh, ModelError, weld } from '../src/model3d/mesh';
import { buildPart } from '../src/model3d/part';
import { formatOf, readModel } from '../src/model3d/read';
import { MAX_VERTICES } from '../src/model3d/read/assemble';
import { MAX_PACKAGE_BYTES, parseModelPart } from '../src/model3d/read/threemf';

const fixture = (name: string) => join(__dirname, 'fixtures', 'model3d', name);

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'quail-model3d-'));
});
afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

function temp(name: string, bytes: string | Uint8Array): string {
  const path = join(tmp, name);
  writeFileSync(path, bytes);
  return path;
}

/** The smallest and largest corner of a mesh, each coordinate rounded to 6 decimals. */
function bounds(mesh: Mesh): { min: number[]; max: number[] } {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < mesh.positions.length; i++) {
    min[i % 3] = Math.min(min[i % 3], mesh.positions[i]);
    max[i % 3] = Math.max(max[i % 3], mesh.positions[i]);
  }
  const round = (v: number) => Math.round(v * 1e6) / 1e6 + 0;
  return { min: min.map(round), max: max.map(round) };
}

/** The error `readModel` rejects with, for checking its type and words. */
async function refusal(path: string): Promise<Error> {
  return (await readModel(path).catch((e: unknown) => e)) as Error;
}

/** The 10 x 20 x 30 box's corners in quail's Z-up axes, and its faces as outward quads of corner numbers. */
const CORNERS = Array.from({ length: 8 }, (_, n) => [10 * (n & 1), 20 * ((n >> 1) & 1), 30 * ((n >> 2) & 1)]);
const QUADS = [
  [0, 2, 3, 1],
  [4, 5, 7, 6],
  [0, 1, 5, 4],
  [2, 6, 7, 3],
  [0, 4, 6, 2],
  [1, 3, 7, 5],
];

// ---------------------------------------------------------------- glTF

interface Primitive {
  positions: number[];
  indices?: number[];
  mode?: number;
}

/** A glTF document as the tests build and then damage it, reaching into it freely. */
// biome-ignore lint/suspicious/noExplicitAny: the tests edit nested glTF JSON of any shape
type GltfJson = Record<string, any>;

/** The box split at every face, as glTF exporters write it: 24 vertices in glTF's Y-up axes (x, z, -y). */
function gltfCube(): Primitive {
  return {
    positions: QUADS.flatMap((q) => q.flatMap((c) => [CORNERS[c][0], CORNERS[c][2], -CORNERS[c][1]])),
    indices: QUADS.flatMap((_, f) => [0, 1, 2, 0, 2, 3].map((k) => 4 * f + k)),
  };
}

/** A glTF document of one mesh made of `primitives` on one node, and its binary buffer (uint32 indices). */
function gltfOf(primitives: Primitive[]): { json: GltfJson; bin: Buffer } {
  const parts: Buffer[] = [];
  const accessors: Record<string, unknown>[] = [];
  const bufferViews: Record<string, unknown>[] = [];
  let offset = 0;
  const view = (data: Buffer) => {
    bufferViews.push({ buffer: 0, byteOffset: offset, byteLength: data.length });
    parts.push(data);
    offset += data.length;
    return bufferViews.length - 1;
  };
  const meshPrimitives = primitives.map((p) => {
    const positions = Buffer.alloc(4 * p.positions.length);
    p.positions.forEach((v, i) => {
      positions.writeFloatLE(v, 4 * i);
    });
    accessors.push({ bufferView: view(positions), componentType: 5126, count: p.positions.length / 3, type: 'VEC3' });
    const primitive: Record<string, unknown> = { attributes: { POSITION: accessors.length - 1 } };
    if (p.mode !== undefined) primitive.mode = p.mode;
    if (p.indices) {
      const indices = Buffer.alloc(4 * p.indices.length);
      p.indices.forEach((v, i) => {
        indices.writeUInt32LE(v, 4 * i);
      });
      accessors.push({ bufferView: view(indices), componentType: 5125, count: p.indices.length, type: 'SCALAR' });
      primitive.indices = accessors.length - 1;
    }
    return primitive;
  });
  const bin = Buffer.concat(parts);
  const json = {
    asset: { version: '2.0' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }] as Record<string, unknown>[],
    meshes: [{ primitives: meshPrimitives }],
    accessors,
    bufferViews,
    buffers: [{ byteLength: bin.length }] as Record<string, unknown>[],
  };
  return { json, bin };
}

/** A .gltf text with `bin` embedded as a base64 data URI. */
function asGltf({ json, bin }: { json: GltfJson; bin: Buffer }): string {
  json.buffers[0].uri = `data:application/octet-stream;base64,${bin.toString('base64')}`;
  return JSON.stringify(json);
}

/** The glTF cube with `change` made to its JSON, for damaged-file tests. */
function withJson(change: (json: GltfJson) => unknown): { json: GltfJson; bin: Buffer } {
  const doc = gltfOf([gltfCube()]);
  change(doc.json);
  return doc;
}

/** A binary .glb of `json` and `bin`, with `length` overriding the header's total length. */
function asGlb({ json, bin }: { json: Record<string, unknown>; bin: Buffer }, length?: number): Buffer {
  let text = Buffer.from(JSON.stringify(json));
  text = Buffer.concat([text, Buffer.alloc((4 - (text.length % 4)) % 4, 0x20)]);
  const padded = Buffer.concat([bin, Buffer.alloc((4 - (bin.length % 4)) % 4)]);
  const header = Buffer.alloc(20);
  header.write('glTF', 0, 'ascii');
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(length ?? 28 + text.length + padded.length, 8);
  header.writeUInt32LE(text.length, 12);
  header.write('JSON', 16, 'ascii');
  const binHeader = Buffer.alloc(8);
  binHeader.writeUInt32LE(padded.length, 0);
  binHeader.write('BIN\0', 4, 'ascii');
  return Buffer.concat([header, text, binHeader, padded]);
}

describe('readModel on glTF', () => {
  it.each(['cube.glb', 'cube.gltf'])(
    'reads %s as the box in metres, Z up, with 6 faces, 12 edges, 8 vertices',
    async (f) => {
      const raw = await readModel(fixture(f));
      expect(raw.units).toBe('m');
      const mesh = weld(raw);
      expect(mesh.triangles.length / 3).toBe(12);
      expect(mesh.positions.length / 3).toBe(8);
      expect(bounds(mesh)).toEqual({ min: [0, 0, 0], max: [10, 20, 30] });
      const part = buildPart(raw);
      expect([part.faces.length, part.edges.length, part.vertices.length]).toEqual([6, 12, 8]);
    },
  );

  it('applies node translation, rotation, scale and matrix down the tree', async () => {
    const moved = gltfOf([gltfCube()]);
    moved.json.nodes = [
      { translation: [100, 5, 0], children: [1] },
      { mesh: 0, matrix: [2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 1] },
    ];
    expect(bounds(await readModel(temp('moved.gltf', asGltf(moved))))).toEqual({
      min: [100, 0, 5],
      max: [120, 40, 65],
    });
    const turned = gltfOf([gltfCube()]);
    turned.json.nodes = [{ mesh: 0, rotation: [0, 0, Math.SQRT1_2, Math.SQRT1_2] }];
    expect(bounds(await readModel(temp('turned.glb', asGlb(turned))))).toEqual({ min: [-30, 0, 0], max: [0, 20, 10] });
  });

  it('reads every root node when there is no scene', async () => {
    const doc = gltfOf([gltfCube()]);
    delete doc.json.scene;
    delete doc.json.scenes;
    doc.json.nodes = [{ mesh: 0 }, { mesh: 0, translation: [100, 0, 0], children: [2] }, { mesh: 0 }];
    const mesh = await readModel(temp('roots.gltf', asGltf(doc)));
    expect(mesh.triangles.length / 3).toBe(36);
    expect(bounds(mesh)).toEqual({ min: [0, 0, 0], max: [110, 20, 30] });
  });

  it('converts triangle strips and fans, reads unindexed triangles, and skips points and lines', async () => {
    const square = [0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 1, 0];
    const doc = gltfOf([
      { positions: square, indices: [0, 1, 2, 3], mode: 5 },
      { positions: square, indices: [0, 1, 2, 3], mode: 6 },
      { positions: square.concat(square.slice(3, 6), square.slice(9, 12)), mode: 4 },
      { positions: square, mode: 0 },
      { positions: square, indices: [0, 1, 1, 2], mode: 1 },
    ]);
    const mesh = await readModel(temp('strips.gltf', asGltf(doc)));
    expect(Array.from(mesh.triangles)).toEqual([0, 1, 2, 1, 3, 2, 5, 6, 4, 6, 7, 4, 8, 9, 10, 11, 12, 13]);
  });

  it('refuses a .gltf whose data is in another file, and says to export a single .glb', async () => {
    const error = await refusal(fixture('cube-external.gltf'));
    expect(error).toBeInstanceOf(ModelError);
    expect(error.message).toMatch(/cube-external\.gltf.*cube\.bin.*single \.glb/);
  });

  it('refuses compressed meshes and sparse accessors, saying to export without compression', async () => {
    for (const extension of ['KHR_draco_mesh_compression', 'EXT_meshopt_compression']) {
      const doc = gltfOf([gltfCube()]);
      doc.json.extensionsUsed = [extension];
      doc.json.extensionsRequired = [extension];
      const error = await refusal(temp('packed.glb', asGlb(doc)));
      expect(error).toBeInstanceOf(ModelError);
      expect(error.message).toMatch(new RegExp(`packed\\.glb.*${extension}.*without compression`));
    }
    const sparse = gltfOf([gltfCube()]);
    sparse.json.accessors[0].sparse = { count: 1, indices: {}, values: {} };
    expect((await refusal(temp('sparse.glb', asGlb(sparse)))).message).toMatch(/sparse\.glb.*sparse.*without/);
  });

  it('ends every refusal of a damaged glTF with the same next step', async () => {
    const good = asGlb(gltfOf([gltfCube()]));
    const shortChunk = Buffer.from(good);
    shortChunk.writeUInt32LE(100_000, 12);
    const past = gltfOf([gltfCube()]);
    past.json.accessors[0].count = 1000;
    const offset = gltfOf([gltfCube()]);
    offset.json.bufferViews[1].byteOffset = 1 << 30;
    const index = gltfOf([{ positions: [0, 0, 0, 1, 0, 0, 0, 1, 0], indices: [0, 1, 3] }]);
    const nan = gltfOf([{ positions: [0, 0, 0, 1, 0, 0, 0, Number.NaN, 0], indices: [0, 1, 2] }]);
    const cycle = gltfOf([gltfCube()]);
    cycle.json.nodes = [{ mesh: 0, children: [1] }, { children: [0] }];
    const missing = gltfOf([gltfCube()]);
    missing.json.meshes[0].primitives[0].attributes.POSITION = 7;
    const v1 = Buffer.from(good);
    v1.writeUInt32LE(1, 4);
    const damaged: [string, string | Uint8Array][] = [
      ['cut.glb', good.subarray(0, good.length - 40)],
      ['header.glb', good.subarray(0, 8)],
      ['chunk.glb', shortChunk],
      ['version.glb', v1],
      ['json.gltf', '{"asset": {"version": "2.0"}, "nodes": ['],
      ['past.glb', asGlb(past)],
      ['offset.glb', asGlb(offset)],
      ['index.gltf', asGltf(index)],
      ['nan.gltf', asGltf(nan)],
      ['cycle.gltf', asGltf(cycle)],
      ['missing.gltf', asGltf(missing)],
      ['extension.gltf', asGltf(withJson((json) => Object.assign(json, { extensionsRequired: [{ toString: 1 }] })))],
      ['mode.gltf', asGltf(withJson((json) => Object.assign(json.meshes[0].primitives[0], { mode: {} })))],
      ['matrix.gltf', asGltf(withJson((json) => Object.assign(json.nodes[0], { matrix: Array(16).fill({}) })))],
      ['scene.gltf', asGltf(withJson((json) => Object.assign(json, { scene: '0' })))],
      ['length.gltf', asGltf(withJson((json) => Object.assign(json.bufferViews[0], { byteLength: { valueOf: 1 } })))],
      ['uri.gltf', JSON.stringify(withJson((json) => Object.assign(json.buffers[0], { uri: {} })).json)],
    ];
    for (const [name, bytes] of damaged) {
      const error = await refusal(temp(name, bytes));
      expect(error, name).toBeInstanceOf(ModelError);
      expect(error.message, name).toContain(name);
      expect(error.message.endsWith(EXPORT_AGAIN), `${name}: ${error.message}`).toBe(true);
    }
  });

  it('keeps triangles facing outward under a mirroring scale', async () => {
    const mirrored = gltfOf([gltfCube()]);
    mirrored.json.nodes = [{ mesh: 0, scale: [-1, 1, 1] }];
    expect(signedVolume(await readModel(temp('plain.glb', asGlb(gltfOf([gltfCube()])))))).toBeCloseTo(6000);
    expect(signedVolume(await readModel(temp('mirrored.glb', asGlb(mirrored))))).toBeCloseTo(6000);
  });

  it('counts the triangles of every placed mesh before copying any', async () => {
    // A mesh of 1,000 boxes placed by 500 nodes: 6,000,000 triangles, a total only a count made first can know.
    const doc = gltfOf([gltfCube()]);
    doc.json.meshes[0].primitives = Array.from({ length: 1000 }, () => doc.json.meshes[0].primitives[0]);
    doc.json.nodes = Array.from({ length: 500 }, () => ({ mesh: 0 }));
    doc.json.scenes = [{ nodes: doc.json.nodes.map((_: unknown, i: number) => i) }];
    expect((await refusal(temp('instances.glb', asGlb(doc)))).message).toMatch(/has 6,000,000 triangles/);
  });

  it('reads required extensions that leave the shape alone, and refuses others by name', async () => {
    const styled = gltfOf([gltfCube()]);
    styled.json.extensionsRequired = ['KHR_materials_emissive_strength', 'KHR_texture_transform'];
    expect((await readModel(temp('styled.glb', asGlb(styled)))).triangles.length / 3).toBe(12);
    const unknown = gltfOf([gltfCube()]);
    unknown.json.extensionsRequired = ['EXT_mystery_geometry'];
    expect((await refusal(temp('unknown.glb', asGlb(unknown)))).message).toMatch(
      /unknown\.glb needs the glTF extension EXT_mystery_geometry.*without that extension/,
    );
  });

  it('refuses GPU instancing on a node whether or not it is required, saying to apply the instances', async () => {
    const used = withJson((json) => {
      json.extensionsUsed = ['EXT_mesh_gpu_instancing'];
      json.nodes[0].extensions = { EXT_mesh_gpu_instancing: { attributes: { TRANSLATION: 0 } } };
    });
    expect((await refusal(temp('used.glb', asGlb(used)))).message).toMatch(
      /used\.glb places copies of a mesh with EXT_mesh_gpu_instancing.*with instances applied/,
    );
    const required = withJson((json) => {
      json.extensionsRequired = ['EXT_mesh_gpu_instancing'];
    });
    expect((await refusal(temp('required.glb', asGlb(required)))).message).toMatch(/with instances applied/);
  });

  it('reads a data: URI in any case, refuses one that is not base64, and quotes no long URI in full', async () => {
    const doc = gltfOf([gltfCube()]);
    const upper = asGltf(doc).replace('data:application/octet-stream;base64,', 'DATA:application/octet-stream;BASE64,');
    expect((await readModel(temp('upper.gltf', upper))).triangles.length / 3).toBe(12);
    const plain = asGltf(gltfOf([gltfCube()])).replace(';base64,', ',');
    expect((await refusal(temp('plain.gltf', plain))).message).toMatch(/buffer 0 is a data: URI that isn't base64/);
    const far = gltfOf([gltfCube()]);
    far.json.buffers[0].uri = `https://example.com/${'x'.repeat(100_000)}.bin`;
    const message = (await refusal(temp('far.gltf', JSON.stringify(far.json)))).message;
    expect(message).toMatch(/another file \(https:\/\/example\.com\/x+…\)/);
    expect(message.length).toBeLessThan(300);
  });

  it('names the problem in each refusal', async () => {
    const untyped = gltfOf([gltfCube()]);
    delete untyped.json.accessors[0].componentType;
    expect((await refusal(temp('untyped.glb', asGlb(untyped)))).message).toMatch(
      /untyped\.glb isn't a valid glTF file: accessor 0 has no type or component type/,
    );
    const good = asGlb(gltfOf([gltfCube()]));
    expect((await refusal(temp('cut.glb', good.subarray(0, good.length - 40)))).message).toMatch(/truncated/);
    const shortChunk = Buffer.from(good);
    shortChunk.writeUInt32LE(100_000, 12);
    expect((await refusal(temp('chunk.glb', shortChunk))).message).toMatch(/chunk.*past the end/);
    const past = gltfOf([gltfCube()]);
    past.json.accessors[0].count = 1000;
    expect((await refusal(temp('past.glb', asGlb(past)))).message).toMatch(/accessor 0.*past the end of its buffer/);
    const index = gltfOf([{ positions: [0, 0, 0, 1, 0, 0, 0, 1, 0], indices: [0, 1, 3] }]);
    expect((await refusal(temp('index.gltf', asGltf(index)))).message).toMatch(/vertex index 3.*only 3/);
    const cycle = gltfOf([gltfCube()]);
    cycle.json.nodes = [{ mesh: 0, children: [1] }, { children: [0] }];
    expect((await refusal(temp('cycle.gltf', asGltf(cycle)))).message).toMatch(/node 0.*more than once/);
    const quantized = gltfOf([gltfCube()]);
    quantized.json.accessors[0].componentType = 5123;
    expect((await refusal(temp('quantized.glb', asGlb(quantized)))).message).toMatch(
      /quantized\.glb.*positions.*without quantization/,
    );
  });
});

// ---------------------------------------------------------------- 3MF

interface ZipEntry {
  name: string;
  data: string | Buffer;
  stored?: boolean;
  method?: number;
  flags?: number;
  /** The uncompressed size the headers declare, when it should not be the data's. */
  size?: number;
  /** Written as streaming zippers do: flag bit 3, zeros in the local header, a data descriptor after the data. */
  descriptor?: boolean;
}

/**
 * A zip archive of `entries`, deflated unless stored, with `cdOffset` overriding where the end record says its
 * directory is and `comment` as the archive comment.
 */
function zip(entries: ZipEntry[], cdOffset?: number, comment = Buffer.alloc(0)): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const data = Buffer.from(entry.data);
    const body = entry.stored ? data : deflateRawSync(data);
    const name = Buffer.from(entry.name);
    const method = entry.method ?? (entry.stored ? 0 : 8);
    const flags = (entry.flags ?? 0) | (entry.descriptor ? 8 : 0);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    if (!entry.descriptor) {
      local.writeUInt32LE(crc32(data), 14);
      local.writeUInt32LE(body.length, 18);
      local.writeUInt32LE(entry.size ?? data.length, 22);
    }
    local.writeUInt16LE(name.length, 26);
    const descriptor = Buffer.alloc(entry.descriptor ? 16 : 0);
    if (entry.descriptor) {
      descriptor.writeUInt32LE(0x08074b50, 0);
      descriptor.writeUInt32LE(crc32(data), 4);
      descriptor.writeUInt32LE(body.length, 8);
      descriptor.writeUInt32LE(data.length, 12);
    }
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc32(data), 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(entry.size ?? data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, name, body, descriptor);
    centrals.push(central, name);
    offset += 30 + name.length + body.length + descriptor.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(cdOffset ?? offset, 16);
  end.writeUInt16LE(comment.length, 20);
  return Buffer.concat([...locals, directory, end, comment]);
}

const CORE = 'http://schemas.microsoft.com/3dmanufacturing/core/2015/02';

/** The box as a 3MF `<object>` with eight shared vertices. */
function boxObject(id: number): string {
  const vertices = CORNERS.map(([x, y, z]) => `<vertex x="${x}" y="${y}" z="${z}"/>`).join('');
  const triangles = QUADS.flatMap(([a, b, c, d]) => [
    `<triangle v1="${a}" v2="${b}" v3="${c}"/>`,
    `<triangle v1="${a}" v2="${c}" v3="${d}"/>`,
  ]).join('');
  return `<object id="${id}" type="model"><mesh><vertices>${vertices}</vertices><triangles>${triangles}</triangles></mesh></object>`;
}

/** A model part: `resources` and `build` inside `<model>`, with `attributes` on the model element. */
function modelXml(resources: string, build: string | undefined, attributes = 'unit="millimeter"'): string {
  return (
    `<?xml version="1.0" encoding="UTF-8"?>\n<model ${attributes} xmlns="${CORE}">` +
    `<resources>${resources}</resources>${build === undefined ? '' : `<build>${build}</build>`}</model>`
  );
}

/** A 3MF package holding `model` at `3D/3dmodel.model`, found through `_rels/.rels`. */
function package3mf(model: string): Buffer {
  return zip([
    { name: '_rels/.rels', data: rels('/3D/3dmodel.model') },
    { name: '3D/3dmodel.model', data: model },
  ]);
}

function rels(target: string): string {
  return (
    '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    `<Relationship Target="${target}" Id="rel0" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/>` +
    '</Relationships>'
  );
}

const PRODUCTION = 'unit="millimeter" xmlns:p="http://schemas.microsoft.com/3dmanufacturing/production/2015/06"';
const MOVE_X = '1 0 0 0 1 0 0 0 1 100 0 0';
/** A quarter turn about z, row-major for row vectors: x' = -y, y' = x. */
const TURN_Z = '0 1 0 -1 0 0 0 0 1 0 0 0';

/** A sub-part holding the box as object 1, with `attributes` on its model element. */
function objectPart(attributes = 'unit="millimeter"'): string {
  return modelXml(boxObject(1), undefined, attributes);
}

/** A package whose root part is `root`, with the other `parts` by path. */
function multiPart(root: string, parts: Record<string, string>): Buffer {
  return zip([
    { name: '_rels/.rels', data: rels('/3D/3dmodel.model') },
    { name: '3D/3dmodel.model', data: root },
    ...Object.entries(parts).map(([name, data]) => ({ name, data })),
  ]);
}

/** The volume a closed mesh encloses, signed: positive when its triangles face outward. */
function signedVolume(mesh: Mesh): number {
  const p = mesh.positions;
  let sum = 0;
  for (let t = 0; t < mesh.triangles.length; t += 3) {
    const [a, b, c] = [3 * mesh.triangles[t], 3 * mesh.triangles[t + 1], 3 * mesh.triangles[t + 2]];
    sum +=
      p[a] * (p[b + 1] * p[c + 2] - p[b + 2] * p[c + 1]) -
      p[a + 1] * (p[b] * p[c + 2] - p[b + 2] * p[c]) +
      p[a + 2] * (p[b] * p[c + 1] - p[b + 1] * p[c]);
  }
  return sum / 6;
}

describe('readModel on 3MF', () => {
  it('reads cube.3mf as the box in millimetres, with 6 faces, 12 edges, 8 vertices', async () => {
    const raw = await readModel(fixture('cube.3mf'));
    expect(raw.units).toBe('mm');
    const mesh = weld(raw);
    expect(mesh.triangles.length / 3).toBe(12);
    expect(mesh.positions.length / 3).toBe(8);
    expect(bounds(mesh)).toEqual({ min: [0, 0, 0], max: [10, 20, 30] });
    const part = buildPart(raw);
    expect([part.faces.length, part.edges.length, part.vertices.length]).toEqual([6, 12, 8]);
  });

  it('applies a build item transform as the row-major 3x4 matrix the specification defines', async () => {
    const moved = modelXml(boxObject(1), '<item objectid="1" transform="1 0 0 0 1 0 0 0 1 5 6 7"/>');
    expect(bounds(await readModel(temp('moved.3mf', package3mf(moved))))).toEqual({
      min: [5, 6, 7],
      max: [15, 26, 37],
    });
    // Row-major: x' = x·m00 + y·m10 + z·m20 + m30, so this turns +x into +y and +y into -x.
    const turned = modelXml(boxObject(1), '<item objectid="1" transform="0 1 0 -1 0 0 0 0 1 0 0 0"/>');
    expect(bounds(await readModel(temp('turned.3mf', package3mf(turned))))).toEqual({
      min: [-20, 0, 0],
      max: [0, 10, 30],
    });
  });

  it('places components inside the object that holds them, then the build item', async () => {
    const assembly =
      `${boxObject(1)}<object id="2" type="model"><components>` +
      '<component objectid="1"/><component objectid="1" transform="1 0 0 0 1 0 0 0 1 100 0 0"/>' +
      '</components></object>';
    const xml = modelXml(assembly, '<item objectid="2" transform="1 0 0 0 1 0 0 0 1 0 0 50"/>');
    const mesh = await readModel(temp('assembly.3mf', package3mf(xml)));
    expect(mesh.triangles.length / 3).toBe(24);
    expect(bounds(mesh)).toEqual({ min: [0, 0, 50], max: [110, 20, 80] });
  });

  it('uses every mesh object when there is no build, and names the unit', async () => {
    const two = modelXml(`${boxObject(1)}${boxObject(2)}`, undefined, 'unit="inch"');
    const mesh = await readModel(temp('two.3mf', package3mf(two)));
    expect(mesh.triangles.length / 3).toBe(24);
    expect(mesh.units).toBe('in');
    for (const [unit, label] of [
      ['micron', 'µm'],
      ['centimeter', 'cm'],
      ['foot', 'ft'],
      ['meter', 'm'],
    ]) {
      const xml = modelXml(boxObject(1), '<item objectid="1"/>', `unit="${unit}"`);
      expect((await readModel(temp(`${unit}.3mf`, package3mf(xml)))).units).toBe(label);
    }
  });

  it('finds the model part through its relationship, or at 3D/3dmodel.model without one, stored or deflated', async () => {
    const xml = modelXml(boxObject(1), '<item objectid="1"/>');
    const elsewhere = zip([
      { name: '_rels/.rels', data: rels('/3D/Part.model') },
      { name: '3D/Part.model', data: xml, stored: true },
    ]);
    expect((await readModel(temp('elsewhere.3mf', elsewhere))).triangles.length / 3).toBe(12);
    const bare = zip([{ name: '3D/3dmodel.model', data: xml }]);
    expect((await readModel(temp('bare.3mf', bare))).triangles.length / 3).toBe(12);
  });

  it('reads objects kept in other parts of the package through p:path, as Bambu Studio writes them', async () => {
    const root = modelXml(
      `<object id="2"><components><component p:path="/3D/Objects/object_1.model" objectid="1" transform="${MOVE_X}"/></components></object>`,
      '<item objectid="2"/>',
      PRODUCTION,
    );
    const mesh = await readModel(temp('bambu.3mf', multiPart(root, { '3D/Objects/object_1.model': objectPart() })));
    expect(mesh.triangles.length / 3).toBe(12);
    expect(bounds(mesh)).toEqual({ min: [100, 0, 0], max: [110, 20, 30] });
  });

  it('reads a build item that names its part, a percent-encoded path, and a path naming the root part', async () => {
    const item = modelXml('', '<item p:path="/3D/Objects/object_1.model" objectid="1"/>', PRODUCTION);
    const fromItem = multiPart(item, { '3D/Objects/object_1.model': objectPart() });
    expect(bounds(await readModel(temp('item.3mf', fromItem)))).toEqual({ min: [0, 0, 0], max: [10, 20, 30] });
    const encoded = modelXml('', '<item p:path="/3D/Objects/my%20part.model" objectid="1"/>', PRODUCTION);
    const spaced = multiPart(encoded, { '3D/Objects/my part.model': objectPart() });
    expect((await readModel(temp('encoded.3mf', spaced))).triangles.length / 3).toBe(12);
    const self = modelXml(
      `${boxObject(1)}<object id="2"><components><component p:path="/3D/3dmodel.model" objectid="1"/></components></object>`,
      '<item objectid="2"/>',
      PRODUCTION,
    );
    expect((await readModel(temp('self.3mf', multiPart(self, {})))).triangles.length / 3).toBe(12);
  });

  it('refuses a part path that leaves the package, a missing part, p:path in a sub-part, and a mixed unit', async () => {
    const naming = (path: string) => modelXml('', `<item p:path="${path}" objectid="1"/>`, PRODUCTION);
    const parts = { '3D/Objects/object_1.model': objectPart() };
    const cases: [string, Buffer, RegExp][] = [
      ['dots.3mf', multiPart(naming('/3D/Objects/../../object_1.model'), parts), /isn't a path in the package/],
      ['relative.3mf', multiPart(naming('3D/Objects/object_1.model'), parts), /isn't a path in the package/],
      ['backslash.3mf', multiPart(naming('/3D%5CObjects/object_1.model'), parts), /isn't a path in the package/],
      ['percent.3mf', multiPart(naming('/3D/Objects/%E0%A4%A.model'), parts), /isn't a path in the package/],
      ['gone.3mf', multiPart(naming('/3D/Objects/object_2.model'), parts), /object_2\.model.*doesn't have/],
      [
        'nested.3mf',
        multiPart(naming('/3D/Objects/object_1.model'), {
          '3D/Objects/object_1.model': modelXml(
            '<object id="1"><components><component p:path="/3D/Objects/object_2.model" objectid="1"/></components></object>',
            undefined,
            PRODUCTION,
          ),
          '3D/Objects/object_2.model': objectPart(),
        }),
        /object_1\.model" names another part, which only the root model may do/,
      ],
      [
        'units.3mf',
        multiPart(naming('/3D/Objects/object_1.model'), {
          '3D/Objects/object_1.model': objectPart('unit="inch"'),
        }),
        /object_1\.model" is in inches and its root model in millimetres/,
      ],
    ];
    for (const [name, bytes, words] of cases) {
      const error = await refusal(temp(name, bytes));
      expect(error, name).toBeInstanceOf(ModelError);
      expect(error.message, name).toMatch(words);
      expect(error.message.endsWith(EXPORT_AGAIN), `${name}: ${error.message}`).toBe(true);
    }
  });

  it('refuses parts that together declare more than the package budget, before inflating them', async () => {
    const root = modelXml(
      '',
      '<item p:path="/3D/Objects/a.model" objectid="1"/><item p:path="/3D/Objects/b.model" objectid="1"/>',
      PRODUCTION,
    );
    const half = Math.ceil(MAX_PACKAGE_BYTES / 2);
    const bytes = zip([
      { name: '3D/3dmodel.model', data: root },
      // Each declares half the budget over tiny data: inflating either would be refused as damaged, not as too big.
      { name: '3D/Objects/a.model', data: objectPart(), size: half },
      { name: '3D/Objects/b.model', data: objectPart(), size: half },
    ]);
    expect((await refusal(temp('budget.3mf', bytes))).message).toMatch(
      /budget\.3mf's model parts come to .* bytes.*up to/,
    );
  });

  it('looks parts up in constant time, so many spellings over many entries stay fast', async () => {
    // 65,000 entries before the part and 16,384 case spellings of it: comparing each reference with every entry took
    // 17.6 s.
    // The bound is a time, set ten times above what the map lookup takes on a busy machine (well under 200 ms here)
    // and far below the old cost, so it fails only if lookups go back to scanning the directory.
    const part = '3D/Objects/abcdefghijklmn.model';
    const spellings = Array.from({ length: 2 ** 14 }, (_, n) =>
      [...part].map((c, i) => (i >= 11 && i < 25 && (n >> (i - 11)) & 1 ? c.toUpperCase() : c)).join(''),
    );
    expect(new Set(spellings).size).toBe(2 ** 14);
    const components = spellings.map((path) => `<component p:path="/${path}" objectid="1"/>`).join('');
    const root = modelXml(
      `<object id="9"><components>${components}</components></object>`,
      '<item objectid="9"/>',
      PRODUCTION,
    );
    const filler = Array.from({ length: 65_000 }, (_, i) => ({ name: `f/${i}`, data: '', stored: true }));
    const path = temp(
      'spellings.3mf',
      zip([{ name: '3D/3dmodel.model', data: root }, ...filler, { name: part, data: objectPart() }]),
    );
    const started = performance.now();
    const mesh = await readModel(path);
    expect(performance.now() - started).toBeLessThan(2000);
    expect(mesh.triangles.length / 3).toBe(12 * 2 ** 14);
  });

  it('reads and charges a part named by two spellings once', async () => {
    // The part declares just over half the budget over tiny data. Charged twice it would be refused for the
    // budget; charged once it passes and is then refused for its size, which proves it is counted once.
    const root = modelXml(
      '<object id="9"><components><component p:path="/3D/Objects/a.model" objectid="1"/>' +
        '<component p:path="/3D/OBJECTS/%41.MODEL" objectid="1"/></components></object>',
      '<item objectid="9"/>',
      PRODUCTION,
    );
    const size = Math.floor(MAX_PACKAGE_BYTES / 2) + 1;
    const bytes = zip([
      { name: '3D/3dmodel.model', data: root },
      { name: '3D/Objects/a.model', data: objectPart(), size },
    ]);
    expect((await refusal(temp('twice.3mf', bytes))).message).toMatch(/a\.model is \d+ bytes where it declares/);
  });

  it('shows no control characters from the file in a message', async () => {
    const xml = modelXml('', '<item p:path="/%1B[2J%1B[31mX" objectid="1"/>', PRODUCTION);
    const message = (await refusal(temp('escape.3mf', multiPart(xml, {})))).message;
    expect(message).toContain('"\uFFFD[2J\uFFFD[31mX", which the package doesn\'t have');
    expect(message).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
  });

  it('says an astronomical total rounded', async () => {
    // 31 levels of objects, each holding the one below 1,000 times: 12 × 1000^31 triangles.
    let objects = boxObject(0);
    for (let level = 1; level <= 31; level++) {
      objects += `<object id="${level}"><components>${`<component objectid="${level - 1}"/>`.repeat(1000)}</components></object>`;
    }
    const message = (await refusal(temp('dag.3mf', package3mf(modelXml(objects, '<item objectid="31"/>'))))).message;
    expect(message).toMatch(/dag\.3mf has about 1\.2 × 10\^94 triangles/);
    expect(message.length).toBeLessThan(200);
  });

  it('counts vertices as it parses, refusing past the limit before reading the rest of the part', () => {
    // Two vertices take the count past MAX_VERTICES; the part is cut short after them, so reading on would end
    // in a truncation refusal instead.
    const xml = `<model xmlns="${CORE}"><resources><object id="1"><mesh><vertices><vertex x="0" y="0" z="0"/><vertex x="1" y="0" z="0"/><vert`;
    const counts = { vertices: MAX_VERTICES - 1, triangles: 0 };
    expect(() => parseModelPart(xml, { name: 'x.3mf', path: '3D/3dmodel.model', counts })).toThrow(
      /x\.3mf has more than 15,000,000 vertices/,
    );
  });

  it('counts the triangles of every placement before copying any', async () => {
    // 1,000 boxes in one object, placed by 500 build items: 6,000,000 triangles. Only a count made before copying
    // knows the whole total; a refusal while copying would stop at just over 5,000,000.
    const many = Array.from({ length: 1000 }, () => '<component objectid="1"/>').join('');
    const items = Array.from({ length: 500 }, () => '<item objectid="2"/>').join('');
    const xml = modelXml(`${boxObject(1)}<object id="2"><components>${many}</components></object>`, items);
    expect((await refusal(temp('instances.3mf', package3mf(xml)))).message).toMatch(/has 6,000,000 triangles/);
  });

  it('places a component and its build item in that order', async () => {
    const nested = (component: string, item: string) =>
      modelXml(
        `${boxObject(1)}<object id="2"><components><component objectid="1" transform="${component}"/></components></object>`,
        `<item objectid="2" transform="${item}"/>`,
      );
    const turnedThenMoved = package3mf(nested(TURN_Z, MOVE_X));
    expect(bounds(await readModel(temp('a.3mf', turnedThenMoved)))).toEqual({ min: [80, 0, 0], max: [100, 10, 30] });
    const movedThenTurned = package3mf(nested(MOVE_X, TURN_Z));
    expect(bounds(await readModel(temp('b.3mf', movedThenTurned)))).toEqual({ min: [-20, 100, 0], max: [0, 110, 30] });
  });

  it('keeps triangles facing outward under a mirroring transform', async () => {
    const plain = await readModel(temp('plain.3mf', package3mf(modelXml(boxObject(1), '<item objectid="1"/>'))));
    expect(signedVolume(plain)).toBeCloseTo(6000);
    const mirror = modelXml(boxObject(1), '<item objectid="1" transform="-1 0 0 0 1 0 0 0 1 0 0 0"/>');
    expect(signedVolume(await readModel(temp('mirror.3mf', package3mf(mirror))))).toBeCloseTo(6000);
  });

  it('reads an entry written with a data descriptor, and passes over a fake end record in the comment', async () => {
    const xml = modelXml(boxObject(1), '<item objectid="1"/>');
    const streamed = zip([{ name: '3D/3dmodel.model', data: xml, descriptor: true }]);
    expect((await readModel(temp('streamed.3mf', streamed))).triangles.length / 3).toBe(12);
    const fake = Buffer.alloc(22);
    fake.writeUInt32LE(0x06054b50, 0);
    fake.writeUInt32LE(0x7fffffff, 16);
    const commented = zip(
      [{ name: '3D/3dmodel.model', data: xml }],
      undefined,
      Buffer.concat([fake, Buffer.from('ok')]),
    );
    expect((await readModel(temp('commented.3mf', commented))).triangles.length / 3).toBe(12);
  });

  it('refuses a UTF-16 model part, and quotes no long value in full', async () => {
    const xml = modelXml(boxObject(1), '<item objectid="1"/>');
    const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(xml, 'utf16le')]);
    const wide = zip([{ name: '3D/3dmodel.model', data: utf16 }]);
    expect((await refusal(temp('wide.3mf', wide))).message).toMatch(/wide\.3mf.*UTF-16 text.*UTF-8/);
    const huge = xml.replace('<item objectid="1"/>', `<item objectid="1" transform="${'1 '.repeat(100_000)}"/>`);
    const message = (await refusal(temp('huge.3mf', package3mf(huge)))).message;
    expect(message).toMatch(/transform "1 1 1.*…" isn't twelve numbers/);
    expect(message.length).toBeLessThan(300);
  });

  it('ends every refusal of a damaged 3MF with the same next step', async () => {
    const xml = modelXml(boxObject(1), '<item objectid="1"/>');
    const good = package3mf(xml);
    const flipped = zip([{ name: '3D/3dmodel.model', data: xml, stored: true }]);
    flipped[30 + '3D/3dmodel.model'.length + 5] ^= 1;
    const cyclic = modelXml(
      '<object id="1"><components><component objectid="2"/></components></object>' +
        '<object id="2"><components><component objectid="1"/></components></object>',
      '<item objectid="1"/>',
    );
    const deep = modelXml(
      boxObject(1) +
        Array.from(
          { length: 40 },
          (_, i) => `<object id="${i + 2}"><components><component objectid="${i + 1}"/></components></object>`,
        ).join(''),
      '<item objectid="41"/>',
    );
    const damaged: [string, string | Uint8Array][] = [
      ['notzip.3mf', 'just some text that is not a zip'],
      ['cut.3mf', good.subarray(0, good.length - 30)],
      ['directory.3mf', zip([{ name: '3D/3dmodel.model', data: xml }], 1 << 20)],
      ['zip64.3mf', zip([{ name: '3D/3dmodel.model', data: xml, size: 0xffffffff }])],
      ['bomb.3mf', zip([{ name: '3D/3dmodel.model', data: 'a'.repeat(1 << 20), size: 100 }])],
      ['size.3mf', zip([{ name: '3D/3dmodel.model', data: xml, stored: true, size: xml.length - 1 }])],
      ['crc.3mf', flipped],
      ['missing.3mf', zip([{ name: 'other.txt', data: 'x' }])],
      ['cycle.3mf', package3mf(cyclic)],
      ['deep.3mf', package3mf(deep)],
      ['index.3mf', package3mf(xml.replace('v3="1"', 'v3="8"'))],
      ['wrap.3mf', package3mf(xml.replace('v3="1"', 'v3="4294967296"'))],
      ['nan.3mf', package3mf(xml.replace('x="10"', 'x="NaN"'))],
      ['transform.3mf', package3mf(xml.replace('<item objectid="1"/>', '<item objectid="1" transform="1 0 0"/>'))],
      ['object.3mf', package3mf(xml.replace('<item objectid="1"/>', '<item objectid="9"/>'))],
      ['doctype.3mf', package3mf(xml.replace('<model', '<!DOCTYPE model [<!ENTITY a "b">]><model'))],
      ['unit.3mf', package3mf(xml.replace('millimeter', 'furlong'))],
      ['xml.3mf', package3mf(xml.slice(0, xml.indexOf('<triangle ') + 14))],
    ];
    for (const [name, bytes] of damaged) {
      const error = await refusal(temp(name, bytes));
      expect(error, name).toBeInstanceOf(ModelError);
      expect(error.message, name).toContain(name);
      expect(error.message.endsWith(EXPORT_AGAIN), `${name}: ${error.message}`).toBe(true);
    }
  });

  it('names the problem in each refusal of a crafted archive', async () => {
    const xml = modelXml(boxObject(1), '<item objectid="1"/>');
    const cases: [string, Uint8Array, RegExp][] = [
      ['directory.3mf', zip([{ name: '3D/3dmodel.model', data: xml }], 1 << 20), /directory.*outside/],
      ['huge.3mf', zip([{ name: '3D/3dmodel.model', data: xml, size: 0xfffffffe }]), /4,294,967,294 bytes.*up to/],
      ['bomb.3mf', zip([{ name: '3D/3dmodel.model', data: 'a'.repeat(1 << 20), size: 100 }]), /more than.*100 bytes/],
      ['zip64.3mf', zip([{ name: '3D/3dmodel.model', data: xml, size: 0xffffffff }]), /ZIP64/],
      ['locked.3mf', zip([{ name: '3D/3dmodel.model', data: xml, flags: 1 }]), /encrypted.*without a password/],
      ['bzip.3mf', zip([{ name: '3D/3dmodel.model', data: xml, stored: true, method: 12 }]), /method 12/],
      [
        'cycle.3mf',
        package3mf(
          modelXml(
            '<object id="1"><components><component objectid="2"/></components></object>' +
              '<object id="2"><components><component objectid="1"/></components></object>',
            '<item objectid="1"/>',
          ),
        ),
        /object 1.*contains itself/,
      ],
    ];
    for (const [name, bytes, words] of cases) {
      const error = await refusal(temp(name, bytes));
      expect(error, name).toBeInstanceOf(ModelError);
      expect(error.message, name).toMatch(words);
    }
  });
});

describe('the new formats in the format table', () => {
  it('knows 3MF and glTF by their extensions', () => {
    expect(['a.3mf', 'a.3MF', 'a.glb', 'a.gltf', 'a.GLTF'].map(formatOf)).toEqual([
      '3mf',
      '3mf',
      'gltf',
      'gltf',
      'gltf',
    ]);
  });

  it('lists them when refusing an unknown extension', async () => {
    const error = await refusal(temp('part.dwg', 'x'));
    expect(error.message).toMatch(/3MF.*glTF/);
    expect(error.message).toMatch(/\.3mf.*\.glb or \.gltf/);
  });

  it('reads a glTF by its content, whatever its extension says', async () => {
    const glb = readFileSync(fixture('cube.glb'));
    expect((await readModel(temp('cube-really-binary.gltf', glb))).triangles.length / 3).toBe(12);
  });
});
