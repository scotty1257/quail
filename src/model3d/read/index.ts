import { readFile, stat } from 'node:fs/promises';
import { basename, extname } from 'node:path';
import { checkMesh, MAX_FILE_BYTES, type Mesh, ModelError } from '../mesh';
import { readObj } from './obj';
import { readPly } from './ply';
import { readStl } from './stl';

/** The file formats quail opens as parts. */
export type ModelFormat = 'stl' | 'obj' | 'ply' | 'step' | 'iges' | 'brep';

const FORMAT_OF_EXTENSION: Record<string, ModelFormat> = {
  stl: 'stl',
  obj: 'obj',
  ply: 'ply',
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
      `${name} isn't a 3D model quail reads. It reads STL, OBJ and PLY meshes and STEP, IGES and BREP CAD files ` +
        '(.stl, .obj, .ply, .step or .stp, .iges or .igs, .brep or .brp). Export the part as one of those.',
    );
  }
  signal?.throwIfAborted();
  const info = await stat(path).catch((error: unknown) => {
    throw unreadable(error, name);
  });
  if (!info.isFile()) throw new ModelError(`${name} is a folder, not a file. Give the path of the part file.`);
  if (info.size > MAX_FILE_BYTES) {
    throw new ModelError(
      `${name} is ${Math.ceil(info.size / 2 ** 20)} MB, and quail opens files of up to ${MAX_FILE_BYTES / 2 ** 20} MB. ` +
        'Simplify the part, or export it as binary STL, and open it again.',
    );
  }
  const bytes = await readFile(path, { signal }).catch((error: unknown) => {
    if (signal?.aborted) throw error;
    throw unreadable(error, name);
  });
  const mesh = parse(format, new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength), name);
  checkMesh(mesh, name);
  return mesh;
}

function parse(format: ModelFormat, bytes: Uint8Array, name: string): Mesh {
  switch (format) {
    case 'stl':
      return readStl(bytes, name);
    case 'obj':
      return readObj(bytes, name);
    case 'ply':
      return readPly(bytes, name);
    default:
      throw new ModelError(
        `${name} is a ${format.toUpperCase()} file, and quail can't read CAD files yet. Export it as STL, OBJ or PLY to open it.`,
      );
  }
}

/** A file system error in words: the common codes plainly, anything else with the system's own message. */
function unreadable(error: unknown, name: string): ModelError {
  const code = (error as NodeJS.ErrnoException).code;
  if (code === 'ENOENT') return new ModelError(`${name}: there is no such file. Check the path.`);
  if (code === 'EACCES' || code === 'EPERM')
    return new ModelError(`quail isn't allowed to read ${name}. Check the file's permissions.`);
  return new ModelError(`quail can't read ${name}: ${(error as Error).message}. Check the path and try again.`);
}
