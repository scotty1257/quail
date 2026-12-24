import { readFile, stat } from 'node:fs/promises';
import { basename, extname } from 'node:path';
import { specialKind } from '../../util/plainfile';
import { checkMesh, MAX_FILE_BYTES, type Mesh, ModelError, unreadable } from '../mesh';
import { readCad } from './cad';
import { readGltf } from './gltf';
import { readObj } from './obj';
import { readPly } from './ply';
import { readStl } from './stl';
import { readThreeMf } from './threemf';

/** The file formats quail opens as parts. */
export type ModelFormat = 'stl' | 'obj' | 'ply' | '3mf' | 'gltf' | 'step' | 'iges' | 'brep';

const FORMAT_OF_EXTENSION: Record<string, ModelFormat> = {
  stl: 'stl',
  obj: 'obj',
  ply: 'ply',
  '3mf': '3mf',
  glb: 'gltf',
  gltf: 'gltf',
  step: 'step',
  stp: 'step',
  iges: 'iges',
  igs: 'iges',
  brep: 'brep',
  brp: 'brep',
};

/** The format a path names by its extension, in any case, or undefined for a file quail doesn't open as a part. */
export function formatOf(path: string): ModelFormat | undefined {
  const extension = extname(path).slice(1).toLowerCase();
  return Object.hasOwn(FORMAT_OF_EXTENSION, extension) ? FORMAT_OF_EXTENSION[extension] : undefined;
}

/**
 * Reads a part file into a mesh, as the file has it (not yet welded). Throws a ModelError whose message names the
 * file and what was wrong: an extension quail doesn't read, a missing or oversized file, a damaged or truncated one,
 * or one with no triangles. An aborted `signal` rejects with its AbortError, not a ModelError.
 */
export async function readModel(path: string, signal?: AbortSignal): Promise<Mesh> {
  const name = basename(path);
  const format = formatOf(path);
  if (!format) {
    throw new ModelError(
      `${name} isn't a 3D model quail reads. It reads STL, OBJ, PLY, 3MF and glTF meshes and STEP, IGES and BREP ` +
        'CAD files (.stl, .obj, .ply, .3mf, .glb or .gltf, .step or .stp, .iges or .igs, .brep or .brp). ' +
        'Export the part as one of those.',
    );
  }
  signal?.throwIfAborted();
  const info = await stat(path).catch((error: unknown) => {
    throw unreadable(error, name);
  });
  if (!info.isFile())
    throw new ModelError(`${name} is ${specialKind(info) ?? 'a folder'}, not a file. Give the path of the part file.`);
  if (info.size > MAX_FILE_BYTES) {
    throw new ModelError(
      `${name} is ${Math.ceil(info.size / 2 ** 20)} MB, and quail opens files of up to ${MAX_FILE_BYTES / 2 ** 20} MB. ` +
        'Simplify the part, or export it as binary STL, and open it again.',
    );
  }
  if (format === 'step' || format === 'iges' || format === 'brep') {
    const mesh = await readCad(path, format, signal);
    checkMesh(mesh, name);
    return mesh;
  }
  const bytes = await readFile(path, { signal }).catch((error: unknown) => {
    if (signal?.aborted) throw error;
    throw unreadable(error, name);
  });
  const mesh = parse(format, new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength), name);
  checkMesh(mesh, name);
  return mesh;
}

function parse(format: 'stl' | 'obj' | 'ply' | '3mf' | 'gltf', bytes: Uint8Array, name: string): Mesh {
  switch (format) {
    case 'stl':
      return readStl(bytes, name);
    case 'obj':
      return readObj(bytes, name);
    case 'ply':
      return readPly(bytes, name);
    case '3mf':
      return readThreeMf(bytes, name);
    case 'gltf':
      return readGltf(bytes, name);
  }
}
