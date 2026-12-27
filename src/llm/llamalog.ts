import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { dataDir } from '../paths';

/**
 * Why llama-server couldn't load a model, read from its log. The router only says "model name=<id> failed to load"
 * (or marks the model `failed` in its list); the reason (a damaged GGUF, an architecture this llama.cpp doesn't
 * know, too little GPU memory) is in what the model's own server wrote to llama-server.log before it exited.
 */

/** Where quail's llama-server writes its output (the router's and every model server's). */
export const llamaLogPath = () => join(dataDir(), 'llama-server.log');

/** How much of the end of the log to read: a load writes a few hundred lines, and the log grows for months. */
const TAIL_BYTES = 512 * 1024;

/** Lines that only say a load failed, never why. */
const GENERIC =
  /failed to load model|exiting due to model loading error|backend is in error state|failed to fit params/i;

/** Lines that name the cause outright: preferred over the first error line, which can be a symptom. */
const TELLING =
  /insufficient memory|out of memory|failed to allocate|unknown model architecture|invalid magic|unsupported|not within the file bounds|unexpectedly reached end of file|failed to read/i;

/**
 * The line in `log` that says why the last attempt to load `id` failed, without its timestamp and function name,
 * or undefined when the log has no attempt for `id` or no error from it. Each model server's lines carry its port
 * (`[54734] 0.00.052 E …`), which the router's "spawning server instance with name=<id> on port <n>" line gives.
 */
export function loadFailureCause(log: string, id: string): string | undefined {
  const spawn = `spawning server instance with name=${id} on port `;
  const at = log.lastIndexOf(spawn);
  if (at < 0) return undefined;
  const port = /^\d+/.exec(log.slice(at + spawn.length))?.[0];
  if (!port) return undefined;
  const prefix = `[${port}] `;
  const errors: string[] = [];
  for (const line of log.slice(at).split('\n')) {
    if (!line.startsWith(prefix)) continue;
    const m = /^\S+ E (.*)$/.exec(line.slice(prefix.length));
    if (!m) continue;
    // "srv    load_model: …", "gguf_init_from_reader: …": the module tag and the function name say nothing to the user.
    const text = m[1]
      .replace(/^(srv|cmn)\s+/, '')
      .replace(/^[a-z]\w*_\w*:\s+/, '')
      .trim();
    if (text && !GENERIC.test(text) && !errors.includes(text)) errors.push(text);
  }
  return errors.find((e) => TELLING.test(e)) ?? errors[0];
}

/** What to do about a load that failed for `cause`, or undefined when there is nothing better than reading the log. */
export function loadFailureHint(cause: string): string | undefined {
  // A new architecture may be in no llama.cpp release yet (Matilda-Quokka's 'quokka' needs a patched build), so an
  // upgrade is only the first thing to try.
  const unknownArch = /unknown model architecture:?\s*(?:'([^']+)')?/i.exec(cause);
  if (unknownArch) {
    const arch = unknownArch[1] ? `'${unknownArch[1]}' architecture` : 'architecture';
    return `This llama.cpp doesn't support the model's ${arch}: run brew upgrade llama.cpp, then pkill llama-server so quail starts the new one. If the newest release can't load it either, the model card says which llama.cpp build it needs.`;
  }
  if (/insufficient memory|out of memory|failed to allocate/i.test(cause))
    return "The model and its context don't fit in GPU memory: choose a smaller quant, or a smaller -c in [local] args.";
  if (/invalid magic|not within the file bounds|unexpectedly reached end of file|failed to read/i.test(cause))
    return 'The GGUF looks damaged or incomplete: download it again from /model.';
  return undefined;
}

/** The end of llama-server.log, or '' when it can't be read. */
function readLogTail(path: string): string {
  let fd: number | undefined;
  try {
    fd = openSync(path, 'r');
    const size = fstatSync(fd).size;
    const length = Math.min(size, TAIL_BYTES);
    const buf = Buffer.alloc(length);
    readSync(fd, buf, 0, length, size - length);
    return buf.toString('utf8');
  } catch {
    return '';
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * The full message for a model llama-server couldn't load: the cause from its log and what to do about it when the
 * log has one, and always where the log is.
 */
export function loadFailureMessage(id: string): string {
  const path = llamaLogPath();
  const cause = loadFailureCause(readLogTail(path), id);
  if (!cause) return `llama-server couldn't load ${id}. Its output is in ${path}.`;
  const hint = loadFailureHint(cause);
  return `llama-server couldn't load ${id}: ${cause.replace(/\.$/, '')}.${hint ? ` ${hint}` : ''} Its output is in ${path}.`;
}

/**
 * `message` from llama-server's router with the reason added when it is the router's bare "model name=<id> failed to
 * load", the answer a request gets for a model whose server exited while loading. Any other message is returned as is.
 */
export function explainRouterError(message: string): string {
  const id = /model name=(\S+) failed to load/.exec(message)?.[1];
  return id ? loadFailureMessage(id) : message;
}

/**
 * Whether a /v1/models list comes from a router (`--models-dir`), which gives every entry a `status`; a server
 * started with `-m` lists its one model without. An empty list is neither.
 * It is here and not with the llama-server backend, because starting the server needs it before any backend is loaded.
 */
export const isRouterList = (entries: { status?: unknown }[]): boolean =>
  entries.length > 0 && entries.every((m) => m?.status);

/**
 * Whether a request for this entry of a router's list waits while the model loads: it is unloaded, or a load that
 * something else began has not ended. False when the entry doesn't say.
 */
export const mustLoad = (entry: { status?: { value?: unknown } } | undefined): boolean => {
  const value = entry?.status?.value;
  return typeof value === 'string' && value !== 'loaded';
};
