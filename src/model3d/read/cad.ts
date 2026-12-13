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
 * How long a read may take before quail gives up on it: 10 minutes. OpenCascade can spin on a malformed file, and a
 * read that never ends would hold the tool call for ever. A large STEP assembly tessellates in well under a minute on
 * the 48 GB Mac, so ten is generous; past it the part wants simplifying, not more waiting.
 */
export const CAD_READ_TIMEOUT_MS = 10 * 60 * 1000;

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
  const file = await readFile(path, { signal }).catch((error: unknown) => {
    if (signal?.aborted) throw error;
    throw unreadable(error, name);
  });
  const bytes = withoutBom(file);
  if (!startsAs(format, bytes)) throw notThisFormat(name, format);
  if (isCutShort(format, bytes)) {
    throw new ModelError(
      `${name} looks cut short: it ends before ${FORMAT_NAME[format]}'s closing section, so part of it is missing. ` +
        EXPORT_AGAIN,
    );
  }
  const reply = await inWorker(format, ownBytes(bytes), name, signal);
  if (!reply.ok && reply.tooMany !== undefined) checkTriangleCount(reply.tooMany, name);
  if (!reply.ok) throw notThisFormat(name, format);
  const mesh: Mesh = { positions: reply.positions, triangles: reply.triangles, cadFace: reply.cadFace };
  if (reply.units) mesh.units = reply.units;
  return mesh;
}

/** The refusal of a file OpenCascade finds no part in, or that doesn't start as its format does. */
function notThisFormat(name: string, format: CadFormat): ModelError {
  return new ModelError(
    `${name} can't be read: no part was found in it. Check that it is ${FORMAT_NAME[format]}. ${EXPORT_AGAIN}`,
  );
}

/** How much of each end of a file the start and end checks look at: enough for comments and padding around them. */
const ENDS_BYTES = 8 * 1024;

/**
 * The bytes after a UTF-8 byte-order mark, if the file starts with one. OpenCascade finds no part in a STEP or IGES
 * file that starts with one, though an editor may save one that way.
 */
function withoutBom(bytes: Uint8Array): Uint8Array {
  return bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? bytes.subarray(3) : bytes;
}

/**
 * Whether a STEP or IGES file starts as one does, so a file of another kind is told apart from one cut short. It
 * refuses only what is certainly not the format: blank lines and (in STEP) leading comments are skipped, and a
 * byte-order mark is gone already. STEP starts `ISO-10303-21;`; IGES's first line is its start section, S in column 73. BREP is left to
 * OpenCascade.
 */
function startsAs(format: CadFormat, bytes: Uint8Array): boolean {
  if (format === 'brep') return true;
  const head = latin1(bytes, 0, Math.min(bytes.byteLength, ENDS_BYTES));
  if (format === 'step') return /^(?:\s|\/\*[\s\S]*?\*\/)*ISO-10303-21\s*;/i.test(head);
  const first = head.split(/\r\n|\r|\n/).find((line) => line.trim() !== '');
  return first?.[72] === 'S';
}

/**
 * Whether a STEP or IGES file is missing what closes it: `END-ISO-10303-21;` for STEP, the terminate section (T in
 * column 73) for IGES. OpenCascade reads what it can of a truncated IGES and reports success with faces missing, so the
 * end is checked here. Only the file's last ENDS_BYTES are looked at, and the close may be followed by comments,
 * padding or a few more lines, in any line endings. BREP has no such close.
 */
function isCutShort(format: CadFormat, bytes: Uint8Array): boolean {
  if (format === 'brep') return false;
  const tail = latin1(bytes, Math.max(0, bytes.byteLength - ENDS_BYTES), bytes.byteLength);
  if (format === 'step') return !/END-ISO-10303-21\s*;/i.test(tail);
  const lines = tail.split(/\r\n|\r|\n/).filter((line) => line.trim() !== '');
  return !lines.slice(-5).some((line) => line[72] === 'T');
}

/** Bytes `start` to `end` of `bytes` as latin1 text, one character per byte. */
function latin1(bytes: Uint8Array, start: number, end: number): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('latin1', start, end);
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
  let timer: NodeJS.Timeout | undefined;
  return new Promise<CadReply>((resolve, reject) => {
    timer = setTimeout(() => reject(tooSlow()), CAD_READ_TIMEOUT_MS);
    onAbort = () => reject(signal?.reason);
    signal?.addEventListener('abort', onAbort, { once: true });
    worker.once('message', resolve);
    worker.once('error', (error: unknown) => reject(stopped(error instanceof Error ? error.message : String(error))));
    worker.once('exit', (code) => reject(stopped(`its worker ended with code ${code}`)));
  }).finally(() => {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
    void worker.terminate();
  });

  function tooSlow(): ModelError {
    return new ModelError(
      `${name} took longer than ${CAD_READ_TIMEOUT_MS / 60_000} minutes to read, so quail stopped. ` +
        'Simplify the part or export it again, then open it again.',
    );
  }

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
