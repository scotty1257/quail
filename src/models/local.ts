import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { Config, LocalServer } from '../config';
import { fits, type Limits, limitsOf } from '../config/ranges';
import { loadFailureMessage } from '../llm/llamalog';
import { ggufArchitecture, ggufContextLength, hasMtpLayers } from './gguf';
import { whileUsing } from './inuse';
import {
  choosesCtxSize,
  choosesFlashAttn,
  iniSafe,
  LlamaStartError,
  llamaLogPath,
  type ModelListEntry,
  managedLocal,
  modelsFolderPath,
  readModelList,
  singleModelMessage,
} from './llamastart';
import { isQwen4Arch, QWEN4_SAMPLING, type RecommendedSampling } from './sampling';

/**
 * The models in `[local] models`, the folder quail's llama-server serves in router mode (`--models-dir`). One server
 * lists every GGUF there and loads the one a request names, so `local/<id>` picks a model by the id the router gives
 * it. Naming, as llama.cpp b12977 does it: a GGUF at the top of the folder is its file name without `.gguf`; a folder
 * holding a GGUF is the folder's name (`~/models/ornith-35b-gguf/Ornith-1.5-35B-Q4_K_M.gguf` is `ornith-35b-gguf`).
 * Vision projectors (any name with `mmproj` in it), later parts of a split model (`-00002-of-00003`) and folders without a GGUF (MLX
 * models) are not models.
 *
 * Vision: the router attaches the projector in a model's folder by itself (b12977 starts the model's server with
 * `--mmproj <folder>/mmproj-….gguf`, and lists the model in /v1/models with `architecture.input_modalities`
 * ["text", "image"]), so quail passes no `--mmproj`. It reads the folder once, when it starts: a projector added
 * later needs a restart of the router. quail's one `--models-preset` turns on MTP drafting for the models that can
 * (mtpModelIds) and flash attention for the models Metal can run it for (noFlashAttnModelIds, src/models/llamastart.ts).
 */

/** Whether the router has the model in memory, is loading it, or has it on disk only. */
export type LocalModelStatus = 'loaded' | 'loading' | 'unloaded';

export interface LocalModel {
  /** The router's id: `local/<id>` is the quail model name. */
  id: string;
  status: LocalModelStatus;
  /** The GGUF file (the first part of a split model). */
  path?: string;
  /** Bytes on disk, every part of a split model counted. */
  size?: number;
  /** The vision projector (mmproj) in the model's folder, on disk. */
  projector?: string;
  /**
   * Whether the model can see images: the running router's word, else whether its folder has a projector (which the
   * router attaches when it starts). False beside a `projector` means the router started before it was added.
   */
  vision?: boolean;
}

/** A split model's part number and count, from `-00001-of-00003.gguf`. */
const SPLIT = /-(\d{5})-of-(\d{5})\.gguf$/i;

const isGguf = (name: string) => name.toLowerCase().endsWith('.gguf');
const isProjector = (name: string) => name.toLowerCase().includes('mmproj');
const isLaterPart = (name: string) => {
  const m = SPLIT.exec(name);
  return !!m && Number(m[1]) > 1;
};
const fileSize = (path: string) => {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
};

/** The file and size of a model whose first GGUF is `name` in `dir`: a split model's parts are summed. */
function modelFile(dir: string, name: string): { path: string; size: number } {
  const path = join(dir, name);
  const split = SPLIT.exec(name);
  if (!split) return { path, size: fileSize(path) };
  // The parts are <stem>-NNNNN-of-<count>.gguf exactly: `Big-…` and `Bigger-…` are different models.
  const stem = name.slice(0, split.index);
  const parts = readdirSync(dir).filter((f) => {
    const m = SPLIT.exec(f);
    return !!m && f.slice(0, m.index) === stem && m[2] === split[2];
  });
  return { path, size: parts.reduce((n, f) => n + fileSize(join(dir, f)), 0) };
}

/** The first vision projector in a model's folder, if it has one. */
function projectorIn(dir: string): string | undefined {
  try {
    const name = readdirSync(dir)
      .filter((f) => isGguf(f) && isProjector(f))
      .sort()[0];
    return name ? join(dir, name) : undefined;
  } catch {
    return undefined;
  }
}

/** The model GGUFs in `dir` (projectors and later split parts left out), sorted. */
function modelGgufs(dir: string): string[] {
  try {
    return readdirSync(dir)
      .filter((f) => isGguf(f) && !isProjector(f) && !isLaterPart(f) && statSync(join(dir, f)).isFile())
      .sort();
  } catch {
    return [];
  }
}

/** The models in the folder, read from disk, as the router would name them; all `unloaded`. None if it is missing. */
export function scanModelsDir(dir: string): LocalModel[] {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }
  const out: LocalModel[] = [];
  for (const name of entries) {
    if (name.startsWith('.')) continue;
    const full = join(dir, name);
    let isDir: boolean;
    try {
      isDir = statSync(full).isDirectory();
    } catch {
      continue;
    }
    if (!isDir) {
      if (isGguf(name) && !isProjector(name) && !isLaterPart(name))
        out.push({ id: name.slice(0, -'.gguf'.length), status: 'unloaded', ...modelFile(dir, name) });
      continue;
    }
    const first = modelGgufs(full)[0];
    if (!first) continue;
    // Only a folder's projector: the router pairs a model with the mmproj beside it, not one at the top level.
    const projector = projectorIn(full);
    out.push({
      id: name,
      status: 'unloaded',
      ...modelFile(full, first),
      ...(projector ? { projector, vision: true } : {}),
    });
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * The ids of the models in the folder whose GGUF has multi-token-prediction layers, which llama-server can draft
 * with (`--spec-type draft-mtp`). Reads each model's header from disk, not the whole file.
 */
export function mtpModelIds(dir: string): string[] {
  return scanModelsDir(dir)
    .filter((m) => m.path && hasMtpLayers(m.path))
    .map((m) => m.id);
}

/**
 * GGUF architectures llama.cpp's Metal backend has no flash-attention kernel for, so with `--flash-attn on` every
 * attention op falls back to the CPU (98 graph splits per token instead of 2). Measured with llama-bench on the 48 GB
 * Mac, Inkling-2-Mini UD-Q4_K_XL (`inkling2_loop`): flash attention off gives pp512 500 t/s and tg 31 t/s (371 and
 * 25 at 4096 depth); on gives 243 and 20 (66 and 8.6 at 4096 depth).
 */
export const NO_FLASH_ATTN_ARCHS: ReadonlySet<string> = new Set(['inkling2_loop']);

/**
 * The context window quail's llama-server gives a model in NO_FLASH_ATTN_ARCHS. Without flash attention llama.cpp
 * sizes the attention scores for the whole window, and on the 48 GB Mac Inkling-2-Mini UD-Q4_K_XL (17.6 GB) ran out of
 * GPU memory at 131072 (Metal "Insufficient Memory", every reply a "Compute error"); 98304 and 65536 load and answer,
 * and 65536 leaves room for whatever else the Mac runs. Flash attention on fits 131072 but is far slower: llama-bench,
 * llama.cpp 1.2.0, pp512 273 against 560 t/s and tg 6.8 against 32 t/s at 8192 depth.
 */
export const NO_FLASH_ATTN_CTX = 65536;

/** `read` per GGUF path and modification time, so numCtx can ask several times a step without rereading. */
function remembered<T>(read: (path: string) => T): (path: string) => T | undefined {
  const memo = new Map<string, T>();
  return (path) => {
    let key: string;
    try {
      key = `${path}\0${statSync(path).mtimeMs}`;
    } catch {
      return undefined;
    }
    if (!memo.has(key)) memo.set(key, read(path));
    return memo.get(key);
  };
}

const cachedArchitecture = remembered(ggufArchitecture);
const cachedContextLength = remembered(ggufContextLength);

/** The GGUF `local/<id>` names in `dir`: the first model file in the folder `<id>`, or `<id>.gguf` at the top. */
export function modelPathFor(dir: string, id: string): string | undefined {
  if (!id || id.includes('/') || id.startsWith('.')) return undefined;
  const folder = join(dir, id);
  try {
    if (statSync(folder).isDirectory()) {
      const first = modelGgufs(folder)[0];
      return first ? join(folder, first) : undefined;
    }
  } catch {}
  const file = `${folder}.gguf`;
  return existsSync(file) ? file : undefined;
}

/**
 * The context window quail's own llama-server gives `model` when it is not the usual one: NO_FLASH_ATTN_CTX for a
 * model that runs with flash attention off (modelsPresetIni), so the context meter and compaction work to the window
 * the server really has. Undefined for every other model, and when `[local] args` choose flash attention or the window
 * themselves (then the preset sets neither).
 */
export function localContextWindow(config: Config, model: string): number | undefined {
  const local = managedLocal(config, model);
  if (!local || choosesCtxSize(local.args) || choosesFlashAttn(local.args)) return undefined;
  const path = modelPathFor(modelsFolderPath(local), model.slice('local/'.length));
  return path && NO_FLASH_ATTN_ARCHS.has(cachedArchitecture(path) ?? '') ? NO_FLASH_ATTN_CTX : undefined;
}

/** How many tokens of context the model `id` was trained for; undefined when it isn't there or doesn't say. */
function trainedLength(local: LocalServer, id: string): number | undefined {
  const path = modelPathFor(modelsFolderPath(local), id);
  return path ? cachedContextLength(path) : undefined;
}

/** The windows /tune takes for a model: up to what it was trained for, where its GGUF says and config.toml allows it. */
export function ctxSizeLimits(local: LocalServer, id: string): Limits {
  const limits = limitsOf('local.ctxSize');
  return { ...limits, max: Math.min(trainedLength(local, id) ?? limits.max, limits.max) };
}

/**
 * The owner's value for a model in one of `[local]`'s tables, when it may go into the preset INI: a number inside the
 * limits, for an id the file can hold. Checked here too, and not only as config.toml is read, since the INI starts a
 * process.
 */
function ownLoadValue(local: LocalServer, id: string, key: 'ctxSize' | 'batchSize'): number | undefined {
  const value = iniSafe(id) && Object.hasOwn(local[key], id) ? local[key][id] : undefined;
  return fits(value, limitsOf(`local.${key}`)) ? value : undefined;
}

/**
 * The context window the owner set for a model (`[local.ctxSize]`), cut to what it was trained for. Undefined when
 * nothing usable is set, and for a model trained for less than quail works in.
 */
export function tunedCtxSize(local: LocalServer, id: string): number | undefined {
  const value = ownLoadValue(local, id, 'ctxSize');
  if (value === undefined) return undefined;
  const { min, max } = ctxSizeLimits(local, id);
  return max < min ? undefined : Math.min(value, max);
}

/** The prompt batch the owner set for a model (`[local.batchSize]`); undefined when nothing usable is set. */
export const tunedBatchSize = (local: LocalServer, id: string): number | undefined =>
  ownLoadValue(local, id, 'batchSize');

/**
 * The window the owner set for `model` on quail's own llama-server, which it runs with. Undefined for every other
 * model, and when `[local] args` choose the window.
 */
export function tunedContextWindow(config: Config, model: string): number | undefined {
  const local = managedLocal(config, model);
  return local && !choosesCtxSize(local.args) ? tunedCtxSize(local, model.slice('local/'.length)) : undefined;
}

/**
 * What `tuned` says for each model in the folder that has a value set. Only for those: a section of the preset that
 * names no model in the folder would be one more model on the router's list.
 */
export function tunedInFolder(
  local: LocalServer,
  tuned: (local: LocalServer, id: string) => number | undefined,
): [id: string, value: number][] {
  return scanModelsDir(modelsFolderPath(local)).flatMap(({ id }) => {
    const value = tuned(local, id);
    return value === undefined ? [] : [[id, value]];
  });
}

/**
 * The ids of the models in the folder whose architecture is in NO_FLASH_ATTN_ARCHS, which must run with flash
 * attention off. Reads each model's header from disk, not the whole file.
 */
export function noFlashAttnModelIds(dir: string): string[] {
  return scanModelsDir(dir)
    .filter((m) => m.path && NO_FLASH_ATTN_ARCHS.has(ggufArchitecture(m.path) ?? ''))
    .map((m) => m.id);
}

/**
 * The ids of the Qwen4 models in the folder, which get their load and sampling keys in the models preset
 * (QWEN4_PRESET_LINES). Reads each model's header from disk, not the whole file.
 */
export function qwen4ModelIds(dir: string): string[] {
  return scanModelsDir(dir)
    .filter((m) => m.path && isQwen4Arch(ggufArchitecture(m.path)))
    .map((m) => m.id);
}

/**
 * The sampling a request to `model` should carry, for a model that has a recommendation: a Qwen4 GGUF on quail's
 * own llama-server, whose settings differ with thinking. Undefined for every other model, which keeps the
 * `[temperature]` of its mode and the server's defaults. The model is told by its file's architecture, not its
 * folder's name, so a renamed folder still counts and a model merely named after Qwen4 does not.
 */
export function localSampling(config: Config, model: string, think: boolean): RecommendedSampling | undefined {
  const local = managedLocal(config, model);
  if (!local) return undefined;
  const id = model.slice('local/'.length);
  const path = scanModelsDir(modelsFolderPath(local)).find((m) => m.id === id)?.path;
  if (!path || !isQwen4Arch(ggufArchitecture(path))) return undefined;
  return think ? QWEN4_SAMPLING.thinking : QWEN4_SAMPLING.direct;
}

type RouterEntry = ModelListEntry;

/**
 * The router's list, or undefined when nothing answers on the port. A single-model llama-server there (started with
 * `-m`) throws a LlamaStartError saying to stop it: it would answer every `local/<name>` with its one model.
 */
async function routerList(port: number, timeoutMs: number): Promise<RouterEntry[] | undefined> {
  const list = await readModelList(port, timeoutMs);
  if (!list) return undefined;
  if ('single' in list) throw new LlamaStartError(singleModelMessage(port, list.single));
  return list.router;
}

function statusOf(e: RouterEntry): LocalModelStatus {
  const v = e.status?.value;
  return v === 'loaded' || v === 'loading' ? v : 'unloaded';
}

/** Whether the router says the model takes images (undefined from a build that doesn't list modalities). */
const routerVision = (e: RouterEntry): boolean | undefined => e.architecture?.input_modalities?.includes('image');

/** The `--model` path the router starts a model's server with. */
function argPath(e: RouterEntry): string | undefined {
  const args = e.status?.args ?? [];
  const i = args.indexOf('--model');
  return i >= 0 ? args[i + 1] : undefined;
}

/**
 * Every model quail's llama-server can run, for `quail doctor`, `quail models` and the picker: the running server's
 * list (with load status) when it answers on `[local] port`, else the folder read from disk (all `unloaded`).
 * Throws a LlamaStartError when a single-model server (`-m`) holds the port.
 */
export async function listLocalModels(config: Config, o: { timeoutMs?: number } = {}): Promise<LocalModel[]> {
  const scanned = scanModelsDir(modelsFolderPath(config.local));
  const listed = await routerList(config.local.port, o.timeoutMs ?? 2000);
  if (!listed) return scanned;
  const onDisk = new Map(scanned.map((m) => [m.id, m]));
  return listed.map((e) => {
    const disk = onDisk.get(e.id);
    const path = argPath(e) ?? disk?.path;
    const size = disk?.size ?? (path && existsSync(path) ? fileSize(path) : undefined);
    const vision = routerVision(e) ?? disk?.vision;
    return {
      id: e.id,
      status: statusOf(e),
      ...(path ? { path } : {}),
      ...(size !== undefined ? { size } : {}),
      ...(disk?.projector ? { projector: disk.projector } : {}),
      ...(vision !== undefined ? { vision } : {}),
    };
  });
}

/**
 * Whether `local/<id>`'s folder in `[local] models` holds a vision projector: for saying, when the server reports no
 * vision, that a restart is all it needs. False for any other model.
 */
export function hasLocalProjector(config: Config, model: string): boolean {
  if (!managedLocal(config, model)) return false;
  const id = model.slice('local/'.length);
  return !!scanModelsDir(modelsFolderPath(config.local)).find((m) => m.id === id)?.projector;
}

/** Why `local/<id>` can't run: it isn't one of `models`. The message names the folder and what is in it. */
export function missingLocalModel(id: string, models: LocalModel[], folder: string): string | undefined {
  if (models.some((m) => m.id === id)) return undefined;
  const there = models.map((m) => m.id).join(', ');
  const pick = there ? `The models there: ${there}. Use one as local/<name>, or put` : 'It has no GGUF models. Put';
  return `local/${id} isn't in ${folder}. ${pick} the GGUF in ${folder}/${id}/.`;
}

export interface LoadOptions {
  /** How long a load may take. A cold 21 GB load from disk takes about a minute. */
  timeoutMs?: number;
  pollMs?: number;
  /** Stops the wait (the router goes on loading): the promise rejects with the abort reason. */
  signal?: AbortSignal;
}

/**
 * Have the router load `id` and wait until it is in memory, so the first request doesn't sit on the load. The router
 * loads a model the first request names anyway (`--models-autoload`); this is for showing that it is loading (the
 * status bar's "loading" while the startup warmup runs). Already loaded: returns at once. Throws when `id` isn't in
 * the folder, when its server stops while loading (the router logs why into llama-server.log), when it is unloaded
 * while loading, when a single-model server holds the port, or after the timeout.
 */
export const loadLocalModel = (local: LocalServer, id: string, o: LoadOptions = {}): Promise<void> =>
  whileUsing(`local/${id}`, () => loadAndWait(local, id, o), 'loading');

async function loadAndWait(local: LocalServer, id: string, o: LoadOptions): Promise<void> {
  const list = await routerList(local.port, 5000);
  if (!list) throw new Error(`llama-server isn't answering on port ${local.port}.`);
  const missing = missingLocalModel(
    id,
    list.map((e) => ({ id: e.id, status: statusOf(e) })),
    local.models,
  );
  if (missing) throw new Error(missing);
  if (statusOf(list.find((e) => e.id === id)!) === 'loaded') return;
  const first = await askToLoad(local.port, id, o.signal);
  if (first.kind === 'refused') throw new Error(`llama-server refused to load ${id}: ${first.message}`);
  const started = Date.now();
  const timeoutMs = o.timeoutMs ?? 180_000;
  // The router answers 200 only once it has marked the model as loading (llama.cpp's server_models::load), so the
  // load counts as seen from then on. Waiting for a poll to see it missed a model that finished loading and was
  // evicted for another within one poll, and the wait then ran to the timeout (#190). The router never evicts a model
  // that is still loading, so on a large model this is rare; it is what made the test miss on a busy Mac.
  let seenLoading = first.kind === 'accepted';
  // A load refused because another model is still loading is dropped, not queued: it has to be asked for again.
  let busy = first.kind === 'busy';
  while (Date.now() - started < timeoutMs) {
    o.signal?.throwIfAborted();
    await new Promise((r) => setTimeout(r, o.pollMs ?? 500));
    o.signal?.throwIfAborted();
    const e = (await routerList(local.port, 5000))?.find((m) => m.id === id);
    if (!e) continue;
    const status = statusOf(e);
    if (status === 'loaded') return;
    if (status === 'loading') {
      seenLoading = true;
      continue;
    }
    if (seenLoading) {
      if (e.status?.failed) throw new Error(loadFailureMessage(id));
      throw new Error(`${id} was unloaded while loading (another quail may have switched models).`);
    }
    // Not loading and never seen loading: the router refused or dropped the request. Ask again.
    const again = await askToLoad(local.port, id, o.signal);
    if (again.kind === 'refused') throw new Error(`llama-server refused to load ${id}: ${again.message}`);
    busy = again.kind === 'busy';
    if (again.kind === 'accepted') seenLoading = true;
  }
  const why = busy ? ': llama-server kept answering that another model was still loading' : '';
  throw new Error(
    `${id} didn't finish loading within ${Math.round(timeoutMs / 1000)} s${why}. Check ${llamaLogPath()} for what llama-server is doing.`,
  );
}

/**
 * How the router answered POST /models/load: 'accepted' once it has marked the model loading; 'busy' for its 500
 * "model limit reached" (another model is still loading and `--models-max 1` leaves no room) or no answer at all,
 * both worth asking again; 'running' for "model is already running" (another quail asked first: the wait sees it
 * through); 'refused' with the router's message for anything else.
 */
export async function askToLoad(
  port: number,
  id: string,
  signal?: AbortSignal,
): Promise<{ kind: 'accepted' | 'busy' | 'running' } | { kind: 'refused'; message: string }> {
  let res: Response;
  try {
    res = await fetch(`http://127.0.0.1:${port}/models/load`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: id }),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(5000)]) : AbortSignal.timeout(5000),
    });
  } catch {
    signal?.throwIfAborted();
    return { kind: 'busy' };
  }
  if (res.ok) {
    await res.body?.cancel();
    return { kind: 'accepted' };
  }
  const message = routerMessage(await res.text().catch(() => ''));
  if (/model limit reached/i.test(message)) return { kind: 'busy' };
  if (/already running/i.test(message)) return { kind: 'running' };
  return { kind: 'refused', message: message || `HTTP ${res.status}` };
}

/** The message in a router error body (`{ error: { message } }`), or the body itself. */
function routerMessage(body: string): string {
  try {
    const m = (JSON.parse(body) as { error?: { message?: unknown } }).error?.message;
    if (typeof m === 'string') return m;
  } catch {}
  return body.trim().slice(0, 300);
}

/**
 * The startup warmup for a `local/…` model on quail's llama-server: load it, so the status bar shows it loading
 * rather than the first turn sitting silent. Undefined for any other model. Never rejects: a model that can't load
 * is reported by the first request.
 */
export function warmLocalModel(config: Config, model: string): Promise<void> | undefined {
  const local = managedLocal(config, model);
  if (!local) return undefined;
  return loadLocalModel(local, model.slice('local/'.length)).catch(() => {});
}
