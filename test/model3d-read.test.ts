import { chmodSync, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkMesh, EXPORT_AGAIN, MAX_FILE_BYTES, MAX_TRIANGLES, ModelError, weld } from '../src/model3d/mesh';
import { formatOf, readModel } from '../src/model3d/read';

const fixture = (name: string) => join(__dirname, 'fixtures', 'model3d', name);

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'quail-model3d-'));
});
afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

/** Writes `bytes` into the temp directory under `name` and returns the path. */
function temp(name: string, bytes: string | Uint8Array): string {
  const path = join(tmp, name);
  writeFileSync(path, bytes);
  return path;
}

/** The cube's binary STL with its 80-byte header replaced by `header`. */
function binaryCubeWithHeader(header: string): Buffer {
  const bytes = Buffer.from(readFileSync(fixture('cube-binary.stl')));
  bytes.fill(0, 0, 80);
  bytes.write(header, 0, 'ascii');
  return bytes;
}

/** A binary little-endian PLY of the cube: float x, y, z, then faces as uchar-counted int lists. */
function binaryPlyCube(): Buffer {
  const header = [
    'ply',
    'format binary_little_endian 1.0',
    'element vertex 8',
    'property float x',
    'property float y',
    'property float z',
    'element face 6',
    'property list uchar int vertex_indices',
    'end_header',
    '',
  ].join('\n');
  const corners = [0, 1, 3, 2, 4, 5, 7, 6].map((n) => [n & 1, (n >> 1) & 1, (n >> 2) & 1]);
  const quads = [
    [0, 3, 2, 1],
    [4, 5, 6, 7],
    [0, 1, 5, 4],
    [2, 3, 7, 6],
    [1, 2, 6, 5],
    [3, 0, 4, 7],
  ];
  const body = Buffer.alloc(8 * 12 + 6 * 17);
  let o = 0;
  for (const c of corners) for (const x of c) o = body.writeFloatLE(x, o);
  for (const q of quads) {
    o = body.writeUInt8(4, o);
    for (const i of q) o = body.writeInt32LE(i, o);
  }
  return Buffer.concat([Buffer.from(header, 'ascii'), body]);
}

describe('readModel', () => {
  it.each(['cube.stl', 'cube-binary.stl', 'cube.obj', 'cube.ply'])('reads %s as 12 triangles', async (f) => {
    const mesh = weld(await readModel(fixture(f)));
    expect(mesh.triangles.length / 3).toBe(12);
    expect(mesh.positions.length / 3).toBe(8);
  });

  it('reads a binary little-endian PLY', async () => {
    const mesh = weld(await readModel(temp('cube.ply', binaryPlyCube())));
    expect(mesh.triangles.length / 3).toBe(12);
    expect(mesh.positions.length / 3).toBe(8);
  });

  it('reads a binary STL whose header starts with "solid"', async () => {
    const mesh = weld(await readModel(temp('solid.stl', binaryCubeWithHeader('solid cube, but binary'))));
    expect(mesh.triangles.length / 3).toBe(12);
  });

  it('refuses a truncated binary STL in words, naming the file', async () => {
    const path = temp('cut.stl', readFileSync(fixture('cube-binary.stl')));
    truncateSync(path, 84 + 50 * 7 + 20);
    const error = await readModel(path).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ModelError);
    expect((error as Error).message).toContain('cut.stl');
    expect((error as Error).message).toMatch(/truncated/);
  });

  it('refuses a truncated binary STL whose header starts with "solid"', async () => {
    const path = temp('cut-solid.stl', binaryCubeWithHeader('solid looking'));
    truncateSync(path, 84 + 50 * 5);
    await expect(readModel(path)).rejects.toThrow(/cut-solid\.stl.*truncated/);
  });

  it('refuses a text STL cut off in the middle of a facet, or between two facets', async () => {
    const text = readFileSync(fixture('cube.stl'), 'utf8');
    const midFacet = temp('half.stl', text.slice(0, text.indexOf('vertex', text.indexOf('facet', 400)) + 10));
    await expect(readModel(midFacet)).rejects.toThrow(ModelError);
    await expect(readModel(midFacet)).rejects.toThrow(/half\.stl ends in the middle of facet \d+/);
    const betweenFacets = temp('cut.stl', text.slice(0, text.indexOf('endfacet', 400) + 'endfacet'.length));
    await expect(readModel(betweenFacets)).rejects.toThrow(/cut\.stl ends after facet \d+ without its "endsolid"/);
  });

  it('refuses a text STL with a word where a number belongs, naming the facet', async () => {
    const text = readFileSync(fixture('cube.stl'), 'utf8').replace('vertex 0 0 0', 'vertex 0 zero 0');
    await expect(readModel(temp('word.stl', text))).rejects.toThrow(/word\.stl.*facet 1 has "zero"/);
  });

  it('refuses a file with no triangles', async () => {
    await expect(readModel(temp('empty.stl', 'solid empty\nendsolid empty\n'))).rejects.toThrow(
      /empty\.stl.*no triangles/,
    );
    await expect(readModel(temp('points.obj', 'v 0 0 0\nv 1 0 0\n'))).rejects.toThrow(/points\.obj.*no triangles/);
    await expect(readModel(temp('zero.stl', Buffer.alloc(84)))).rejects.toThrow(/zero\.stl.*no triangles/);
  });

  it('refuses an OBJ face that refers to a vertex the file does not have', async () => {
    await expect(readModel(temp('bad.obj', 'v 0 0 0\nv 1 0 0\nf 1 2 3\n'))).rejects.toThrow(/bad\.obj.*line 3/);
    await expect(readModel(temp('bad-neg.obj', 'v 0 0 0\nf -1 -2 -3\n'))).rejects.toThrow(/bad-neg\.obj.*line 2/);
  });

  it('refuses a PLY that ends before its header says it should', async () => {
    const bytes = binaryPlyCube();
    await expect(readModel(temp('short.ply', bytes.subarray(0, bytes.length - 10)))).rejects.toThrow(
      /short\.ply.*ends early/,
    );
    await expect(readModel(temp('nohead.ply', 'ply\nformat ascii 1.0\n'))).rejects.toThrow(/nohead\.ply/);
  });

  it('refuses a PLY whose header claims more elements than the file could hold, without allocating them', async () => {
    const header = 'ply\nformat binary_little_endian 1.0\nelement vertex 4000000000\nproperty float x\nend_header\n';
    await expect(readModel(temp('huge.ply', header))).rejects.toThrow(/huge\.ply/);
  });

  it('reads past a PLY element with no properties, however many it claims, without hanging', async () => {
    const ply = [
      'ply',
      'format ascii 1.0',
      'element vertex 3',
      'property float x',
      'property float y',
      'property float z',
      'element junk 9000000000000000',
      'element face 1',
      'property list uchar int vertex_indices',
      'end_header',
      '0 0 0',
      '1 0 0',
      '0 1 0',
      '3 0 1 2',
      '',
    ].join('\n');
    const started = performance.now();
    const mesh = await readModel(temp('junk.ply', ply));
    expect(performance.now() - started).toBeLessThan(1000);
    expect(Array.from(mesh.triangles)).toEqual([0, 1, 2]);
  });

  it('ends every refusal of a damaged or truncated file with the same next step', async () => {
    const binary = readFileSync(fixture('cube-binary.stl'));
    const text = readFileSync(fixture('cube.stl'), 'utf8');
    const ply = binaryPlyCube();
    const damaged: [string, string | Uint8Array][] = [
      ['cut.stl', binary.subarray(0, 84 + 50 * 7 + 20)],
      ['mid.stl', text.slice(0, text.indexOf('vertex', text.indexOf('facet', 400)) + 10)],
      ['between.stl', text.slice(0, text.indexOf('endfacet', 400) + 'endfacet'.length)],
      ['word.stl', text.replace('vertex 0 0 0', 'vertex 0 zero 0')],
      ['facet.stl', text.replace('outer loop', 'outer hoop')],
      ['bad.obj', 'v 0 0 0\nv 1 0 0\nf 1 2 3\n'],
      ['bad-neg.obj', 'v 0 0 0\nf -1 -2 -3\n'],
      ['short-v.obj', 'v 0 0\n'],
      ['short.ply', ply.subarray(0, ply.length - 10)],
      ['huge.ply', 'ply\nformat binary_little_endian 1.0\nelement vertex 4000000000\nproperty float x\nend_header\n'],
      [
        'index.ply',
        'ply\nformat ascii 1.0\nelement vertex 3\nproperty float x\nproperty float y\nproperty float z\nelement face 1\nproperty list uchar int vertex_indices\nend_header\n0 0 0 1 0 0 0 1 0 3 0 1 7\n',
      ],
    ];
    for (const [name, bytes] of damaged) {
      const error = (await readModel(temp(name, bytes)).catch((e: unknown) => e)) as Error;
      expect(error, name).toBeInstanceOf(ModelError);
      expect(error.message, name).toContain(name);
      expect(error.message.endsWith(EXPORT_AGAIN), `${name}: ${error.message}`).toBe(true);
    }
  });

  it('tells what to do next when a file is empty, of another kind, or not readable', async () => {
    await expect(readModel(temp('empty.stl', 'solid e\nendsolid e\n'))).rejects.toThrow(/Check that it is the part/);
    await expect(readModel(temp('notes.stl', 'hello'))).rejects.toThrow(/Check that it is an STL file/);
    await expect(readModel(temp('part.dwg', 'x'))).rejects.toThrow(/Export the part as one of those/);
    await expect(readModel(temp('part.step', 'x'))).rejects.toThrow(/part\.step.*Check that it is a STEP file/);
    const locked = temp('locked.stl', readFileSync(fixture('cube.stl')));
    chmodSync(locked, 0o000);
    await expect(readModel(locked)).rejects.toThrow(/locked\.stl.*Check the file's permissions/);
    chmodSync(locked, 0o644);
  });

  it('refuses a short binary STL that claims a huge triangle count as truncated, without allocating it', async () => {
    const bytes = Buffer.alloc(84);
    bytes.writeUInt32LE(4_000_000_000, 80);
    await expect(readModel(temp('claims.stl', bytes))).rejects.toThrow(/claims\.stl.*truncated/);
  });

  it('refuses an unknown extension, naming the formats it reads', async () => {
    const path = temp('part.dwg', 'nothing');
    await expect(readModel(path)).rejects.toThrow(ModelError);
    await expect(readModel(path)).rejects.toThrow(/part\.dwg.*STL.*OBJ.*PLY.*STEP.*IGES.*BREP/);
  });

  it('refuses a file over MAX_FILE_BYTES, naming the limit', async () => {
    const path = temp('big.stl', '');
    truncateSync(path, MAX_FILE_BYTES + 1);
    await expect(readModel(path)).rejects.toThrow(/big\.stl.*500 MB/);
  });

  it('refuses a missing file in words', async () => {
    await expect(readModel(join(tmp, 'gone.stl'))).rejects.toThrow(/gone\.stl.*no such file/);
  });

  it('stops when the signal is aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(readModel(fixture('cube.stl'), controller.signal)).rejects.toThrow(/abort/i);
  });
});

describe('formatOf', () => {
  it('knows each format by its extensions, in any case', () => {
    expect(['a.stl', 'a.OBJ', 'a.ply', 'a.stp', 'a.STEP', 'a.igs', 'a.iges', 'a.brep', 'a.brp'].map(formatOf)).toEqual([
      'stl',
      'obj',
      'ply',
      'step',
      'step',
      'iges',
      'iges',
      'brep',
      'brep',
    ]);
    expect(formatOf('notes.txt')).toBeUndefined();
    expect(formatOf('stl')).toBeUndefined();
  });
});

describe('checkMesh', () => {
  const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);

  it('refuses more than MAX_TRIANGLES, naming the limit', () => {
    const triangles = new Uint32Array(3 * (MAX_TRIANGLES + 1));
    expect(() => checkMesh({ positions, triangles }, 'big.stl')).toThrow(/big\.stl.*5,000,000 triangles/);
  });

  it('refuses a triangle that refers to a vertex past the end', () => {
    expect(() => checkMesh({ positions, triangles: new Uint32Array([0, 1, 3]) }, 'x.ply')).toThrow(/x\.ply/);
  });

  it('passes a sound mesh', () => {
    expect(() => checkMesh({ positions, triangles: new Uint32Array([0, 1, 2]) }, 'ok.stl')).not.toThrow();
  });
});

describe('weld', () => {
  it('merges coincident vertices and drops zero-area and NaN triangles', () => {
    const positions = new Float32Array([
      0,
      0,
      0,
      1,
      0,
      0,
      0,
      1,
      0, // triangle 0
      1,
      0,
      0,
      0,
      1,
      0,
      -0,
      0,
      0, // the same corners again (with -0), reversed: a duplicate of every vertex
      0,
      0,
      0,
      2,
      0,
      0,
      4,
      0,
      0, // collinear: zero area
      Number.NaN,
      0,
      0,
      1,
      0,
      0,
      0,
      1,
      0, // NaN
    ]);
    const triangles = new Uint32Array([0, 1, 2, 3, 5, 4, 6, 7, 8, 9, 10, 11, 0, 0, 1]);
    const mesh = weld({ positions, triangles, cadFace: new Uint32Array([7, 8, 9, 10, 11]), units: 'mm' });
    expect(Array.from(mesh.triangles)).toEqual([0, 1, 2, 1, 0, 2]);
    expect(Array.from(mesh.positions)).toEqual([0, 0, 0, 1, 0, 0, 0, 1, 0]);
    expect(Array.from(mesh.cadFace ?? [])).toEqual([7, 8]);
    expect(mesh.units).toBe('mm');
  });

  it('drops triangles that refer to vertices past the end instead of throwing', () => {
    const mesh = weld({
      positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
      triangles: new Uint32Array([0, 1, 9]),
    });
    expect(mesh.triangles.length).toBe(0);
  });
});
