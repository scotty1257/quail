import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32, deflateRawSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EXPORT_AGAIN, type Mesh, ModelError, weld } from '../src/model3d/mesh';
import { buildPart } from '../src/model3d/part';
import { formatOf, readModel } from '../src/model3d/read';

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
    ];
    for (const [name, bytes] of damaged) {
      const error = await refusal(temp(name, bytes));
      expect(error, name).toBeInstanceOf(ModelError);
      expect(error.message, name).toContain(name);
      expect(error.message.endsWith(EXPORT_AGAIN), `${name}: ${error.message}`).toBe(true);
    }
  });

  it('names the problem in each refusal', async () => {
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
}

/** A zip archive of `entries`, deflated unless stored, with `cdOffset` overriding where the end record says its directory is. */
function zip(entries: ZipEntry[], cdOffset?: number): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const data = Buffer.from(entry.data);
    const body = entry.stored ? data : deflateRawSync(data);
    const name = Buffer.from(entry.name);
    const method = entry.method ?? (entry.stored ? 0 : 8);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(entry.flags ?? 0, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc32(data), 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(entry.size ?? data.length, 22);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(entry.flags ?? 0, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc32(data), 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(entry.size ?? data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, name, body);
    centrals.push(central, name);
    offset += 30 + name.length + body.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(cdOffset ?? offset, 16);
  return Buffer.concat([...locals, directory, end]);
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

  it('refuses a model part in another file, named by the production extension', async () => {
    const xml = modelXml(
      boxObject(1),
      '<item objectid="7" p:path="/3D/Objects/part.model"/>',
      'unit="millimeter" xmlns:p="http://schemas.microsoft.com/3dmanufacturing/production/2015/06"',
    );
    const error = await refusal(temp('split.3mf', package3mf(xml)));
    expect(error).toBeInstanceOf(ModelError);
    expect(error.message).toMatch(/split\.3mf.*another file.*part\.model/);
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
