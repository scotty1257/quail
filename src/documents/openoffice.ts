import { Worker } from 'node:worker_threads';
import { workerFile } from '../util/workerfile';
import type { OfficeReply } from './office-worker';
import { DocumentError, type DocumentText } from './text';

/**
 * What one Office file may take. The largest that quail unpacks, a sheet of 700,000 rows, took 2 seconds, and a real
 * document takes far less than either.
 */
const LIMITS = { timeoutMs: 10_000, memoryMb: 1024 };

/** Says that `name` was given up on, and why. */
const tooComplicated = (name: string, why: string) =>
  new DocumentError(
    `${name} is too complicated to read: ${why}. Ask the user for the part of it that matters, in a file of its own.`,
  );

/**
 * The text of the Office file `name` with these bytes, which are a zip; undefined when it is a zip of another kind.
 * It is read in a thread of its own, so quail goes on meanwhile, and one made to be endless ends at `limits` or with
 * `signal`. Throws a DocumentError for one that can't be read.
 */
export async function openOffice(
  bytes: Buffer,
  name: string,
  signal: AbortSignal,
  limits: Partial<typeof LIMITS> = {},
): Promise<DocumentText | undefined> {
  signal.throwIfAborted();
  const { timeoutMs, memoryMb } = { ...LIMITS, ...limits };
  const own = new Uint8Array(bytes); // a small Buffer shares its memory with others, and can't be handed over
  const worker = new Worker(workerFile('office-worker', import.meta.url), {
    workerData: { bytes: own, name },
    transferList: [own.buffer],
    resourceLimits: { maxOldGenerationSizeMb: memoryMb },
  });
  let timer: NodeJS.Timeout | undefined;
  let onAbort = () => {};
  const reply = await new Promise<OfficeReply>((resolve, reject) => {
    // From when it runs: on a busy Mac a thread can take seconds to start, and that says nothing about the file.
    worker.once('online', () => {
      const why = `quail stopped after ${Math.round(timeoutMs / 1000)} seconds`;
      timer = setTimeout(() => reject(tooComplicated(name, why)), timeoutMs);
    });
    onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    worker.once('message', resolve);
    worker.once('error', (e: NodeJS.ErrnoException) => {
      const isMemory = e.code === 'ERR_WORKER_OUT_OF_MEMORY';
      reject(tooComplicated(name, isMemory ? 'it takes more memory than quail gives a document' : 'quail had to stop'));
    });
    worker.once('exit', () => reject(tooComplicated(name, 'quail had to stop')));
  }).finally(() => {
    clearTimeout(timer);
    signal.removeEventListener('abort', onAbort);
    void worker.terminate();
  });
  if ('problem' in reply) throw new DocumentError(reply.problem);
  return reply.document;
}
