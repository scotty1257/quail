import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { checkTriangleCount, EXPORT_AGAIN, MAX_TRIANGLES, type Mesh, ModelError, unreadable } from '../mesh';
import type { CadReply } from './cad-worker';

/** The CAD formats OpenCascade reads for quail. */
export type CadFormat = 'step' | 'iges' | 'brep';

/** Each format's name as a refusal writes it, with its article. */
const FORMAT_NAME: Record<CadFormat, string> = { step: 'a STEP file', iges: 'an IGES file', brep: 'a BREP file' };

/**
 * Reads a STEP, IGES or BREP file into a mesh whose `cadFace` gives each triangle's CAD face, and whose `units` names
 * the file's length unit (STEP and IGES state one; BREP has none). OpenCascade runs in a worker thread, one per read,
 * ended when the read is done or `signal` aborts it, so the engine keeps answering while a large part is tessellated.
 * Throws a ModelError naming the file when it can't be read or OpenCascade finds no part in it; an aborted `signal`
 * rejects with its AbortError.
 */
export async function readCad(path: string, format: CadFormat, signal?: AbortSignal): Promise<Mesh> {
  const name = basename(path);
  signal?.throwIfAborted();
  const bytes = await readFile(path, { signal }).catch((error: unknown) => {
    if (signal?.aborted) throw error;
    throw unreadable(error, name);
  });
  const reply = await inWorker(format, ownBytes(bytes), name, signal);
  if (!reply.ok && reply.tooMany !== undefined) checkTriangleCount(reply.tooMany, name);
  if (!reply.ok) {
    throw new ModelError(
      `${name} can't be read: OpenCascade found no part in it. Check that it is ${FORMAT_NAME[format]}. ${EXPORT_AGAIN}`,
    );
  }
  const mesh: Mesh = { positions: reply.positions, triangles: reply.triangles, cadFace: reply.cadFace };
  if (reply.units) mesh.units = reply.units;
  return mesh;
}

/** The bytes in an ArrayBuffer of their own, so the worker can be handed it without a copy. */
function ownBytes(bytes: Uint8Array): Uint8Array {
  return bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength ? bytes : bytes.slice();
}

/** Runs the worker on the file's bytes and resolves with its reply; it is terminated on every way out. */
function inWorker(format: CadFormat, bytes: Uint8Array, name: string, signal?: AbortSignal): Promise<CadReply> {
  signal?.throwIfAborted();
  const worker = new Worker(workerFile(), {
    workerData: { format, bytes, maxTriangles: MAX_TRIANGLES },
    transferList: [bytes.buffer as ArrayBuffer],
  });
  let onAbort = () => {};
  return new Promise<CadReply>((resolve, reject) => {
    onAbort = () => reject(signal?.reason);
    signal?.addEventListener('abort', onAbort, { once: true });
    worker.once('message', resolve);
    worker.once('error', (error: unknown) => reject(stopped(error instanceof Error ? error.message : String(error))));
    worker.once('exit', (code) => reject(stopped(`its worker ended with code ${code}`)));
  }).finally(() => {
    signal?.removeEventListener('abort', onAbort);
    void worker.terminate();
  });

  function stopped(why: string): ModelError {
    return new ModelError(`OpenCascade stopped while reading ${name} (${why}). ${EXPORT_AGAIN}`);
  }
}

/**
 * The worker's file: dist/cad-worker.js beside the bundle this module is built into (dist/app.js,
 * dist/desktop-engine.mjs), or cad-worker.ts beside this file when it runs from source under vitest.
 */
function workerFile(): URL {
  const built = new URL('./cad-worker.js', import.meta.url);
  return existsSync(fileURLToPath(built)) ? built : new URL('./cad-worker.ts', import.meta.url);
}
