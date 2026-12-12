import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { Config, LocalServer } from './config';
import {
  LlamaStartError,
  llamaLogPath,
  type ModelListEntry,
  managedLocal,
  modelsFolderPath,
  readModelList,
  singleModelMessage,
} from './llamastart';

/**
 * The models in `[local] models`, the folder quail's llama-server serves in router mode (`--models-dir`). One server
 * lists every GGUF there and loads the one a request names, so `local/<id>` picks a model by the id the router gives
 * it. Naming, as llama.cpp b12977 does it: a GGUF at the top of the folder is its file name without `.gguf`; a folder
 * holding a GGUF is the folder's name (`~/models/ornith-35b-gguf/Ornith-1.5-35B-Q4_K_M.gguf` is `ornith-35b-gguf`).
 * Vision projectors (any name with `mmproj` in it), later parts of a split model (`-00002-of-00003`) and folders without a GGUF (MLX
 * models) are not models.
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
    if (first) out.push({ id: name, status: 'unloaded', ...modelFile(full, first) });
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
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
    const path = argPath(e) ?? onDisk.get(e.id)?.path;
    const size = onDisk.get(e.id)?.size ?? (path && existsSync(path) ? fileSize(path) : undefined);
    return { id: e.id, status: statusOf(e), ...(path ? { path } : {}), ...(size !== undefined ? { size } : {}) };
  });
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
}

/**
 * Have the router load `id` and wait until it is in memory, so the first request doesn't sit on the load. The router
 * loads a model the first request names anyway (`--models-autoload`); this is for showing that it is loading (the
 * status bar's "loading" while the startup warmup runs). Already loaded: returns at once. Throws when `id` isn't in
 * the folder, when its server stops while loading (the router logs why into llama-server.log), when it is unloaded
 * while loading, when a single-model server holds the port, or after the timeout.
 */
export async function loadLocalModel(local: LocalServer, id: string, o: LoadOptions = {}): Promise<void> {
  const list = await routerList(local.port, 5000);
  if (!list) throw new Error(`llama-server isn't answering on port ${local.port}.`);
  const missing = missingLocalModel(
    id,
    list.map((e) => ({ id: e.id, status: statusOf(e) })),
    local.models,
  );
  if (missing) throw new Error(missing);
  if (statusOf(list.find((e) => e.id === id)!) === 'loaded') return;
  // "model is already running" (another quail asked first) is fine: the wait below sees it through.
  await fetch(`http://127.0.0.1:${local.port}/models/load`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: id }),
    signal: AbortSignal.timeout(5000),
  })
    .then((r) => r.body?.cancel())
    .catch(() => {});
  const started = Date.now();
  const timeoutMs = o.timeoutMs ?? 180_000;
  let seenLoading = false;
  while (Date.now() - started < timeoutMs) {
    await new Promise((r) => setTimeout(r, o.pollMs ?? 500));
    const e = (await routerList(local.port, 5000))?.find((m) => m.id === id);
    if (!e) continue;
    const status = statusOf(e);
    if (status === 'loaded') return;
    if (status === 'loading') seenLoading = true;
    else if (e.status?.failed) throw new Error(`llama-server couldn't load ${id}. Its output is in ${llamaLogPath()}.`);
    else if (seenLoading) throw new Error(`${id} was unloaded while loading (another quail may have switched models).`);
  }
  throw new Error(
    `${id} didn't finish loading within ${Math.round(timeoutMs / 1000)} s. Check ${llamaLogPath()} for what llama-server is doing.`,
  );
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
