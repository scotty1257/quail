import { type ChildProcess, spawn as nodeSpawn, type SpawnOptions } from 'node:child_process';
import { closeSync, existsSync, openSync, readFileSync, statSync, writeSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { advice } from '../advice';
import { type Config, followTune, type LocalServer } from '../config';
import { isRouterList, llamaLogPath } from '../llm/llamalog';
import { localBaseUrl } from '../llm/providers';
import { configPath, dataDir, slotsDir } from '../paths';
import { ensurePrivateDir, writePrivateFile } from '../privatefs';
import { installedProgram, whyPassedBy } from '../sandbox';
import { untilStopped } from '../util/within';
import {
  mtpModelIds,
  NO_FLASH_ATTN_CTX,
  noFlashAttnModelIds,
  qwen4ModelIds,
  tunedBatchSize,
  tunedCtxSize,
  tunedInFolder,
} from './local';
import { QWEN4_PRESET_LINES } from './sampling';
import { localAddress, noteServerSeen } from './seen';

/**
 * quail's own llama-server, the default backend (PLAN.md v0.8): the `[local]` table names the models folder, the port
 * and the arguments, and quail starts the server in the background when a `local/…` model needs it, as it does
 * `ollama serve` for Ollama names. It runs in router mode: one server for every GGUF in the folder, loading the one a
 * request names (`local/<id>`, see src/models/local.ts) in a child server of its own, one at a time. The server
 * outlives quail, so the loaded model's KV cache stays warm for the next session.
 */

/** `~` or `~/…` from the config, as a real path. */
export function expandHome(p: string): string {
  if (p === '~') return homedir();
  return p.startsWith('~/') ? join(homedir(), p.slice(2)) : p;
}

/**
 * The `[local] models` folder as an absolute path. `~` is the home folder, and so is the base of a relative path:
 * the server runs from the home folder (launch), so this is the folder it reads, and the scan must read the same.
 */
export function modelsFolderPath(local: LocalServer): string {
  const p = expandHome(local.models);
  return isAbsolute(p) ? p : join(homedir(), p);
}

/** One entry of llama-server's `/v1/models`. A router gives each a `status`; a `-m` server lists its model without. */
export interface ModelListEntry {
  id: string;
  status?: { value?: string; args?: string[]; failed?: boolean };
  /** A router's word on what the model takes: "image" among the inputs when it has a vision projector. */
  architecture?: { input_modalities?: string[] };
}

/**
 * What answers `/v1/models` on `port`: a router's entries, the one model of a server started with `-m` (its id, which
 * is the file path unless it was given an alias), or undefined when nothing answers as llama-server does. With `reload`
 * a router first reads its folder and its `--models-preset` file again, and unloads a model whose section changed.
 */
export async function readModelList(
  port: number,
  timeoutMs = 2000,
  o: { reload?: boolean } = {},
): Promise<{ router: ModelListEntry[] } | { single: string } | undefined> {
  const url = `http://127.0.0.1:${port}/v1/models${o.reload ? '?reload=1' : ''}`;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return undefined;
    const data = ((await res.json()) as { data?: unknown }).data;
    if (!Array.isArray(data)) return undefined;
    const entries = data.filter((m): m is ModelListEntry => typeof m?.id === 'string');
    if (isRouterList(entries)) return { router: entries };
    return entries.length ? { single: entries[0].id } : { router: [] };
  } catch {
    return undefined;
  }
}

/** The models a router has in memory, or is loading into it. */
export const inMemory = (router: ModelListEntry[]): ModelListEntry[] =>
  router.filter((m) => m.status?.value === 'loaded' || m.status?.value === 'loading');

/**
 * Asks the router on `port` to unload a model. It says yes before the model is gone, and lists it as loaded until then
 * (llama-server 1.2.0). Never throws: whether it went is in the list (readModelList).
 */
export async function askToUnload(port: number, id: string): Promise<void> {
  await fetch(`http://127.0.0.1:${port}/models/unload`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: id }),
    signal: AbortSignal.timeout(10_000),
  }).catch(() => {});
}

/**
 * Whether a model of the router on `port` works on something now, whoever asked for it. False when it doesn't say
 * within `timeoutMs`: a server may run with `--no-slots`, or answer something else. One that reads a long prompt
 * answers between two batches of it, which can take seconds. A model that isn't loaded is not loaded for this
 * (`autoload=false`, llama-server 1.2.0).
 */
export async function isWorking(port: number, id: string, timeoutMs = 10_000): Promise<boolean> {
  try {
    const url = `http://127.0.0.1:${port}/slots?model=${encodeURIComponent(id)}&autoload=false`;
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    const slots: unknown = res.ok ? await res.json() : undefined;
    return Array.isArray(slots) && slots.some((slot) => slot?.is_processing === true);
  } catch {
    return false;
  }
}

/**
 * Why a `-m` llama-server on the port can't stand in for quail's: it answers every `local/<name>` with its one model,
 * whatever the name says, so a switch to another model would silently not happen.
 */
export const singleModelMessage = (port: number, model: string) =>
  `llama-server on port ${port} serves one model (${model}), not the folder in [local] models: stop it (pkill llama-server) so quail starts one that serves every model.`;

/**
 * The `[local]` server a model runs on: set for a `local/…` model while `local` is still quail's built-in provider at
 * `[local] port`, undefined for every other model and for a user's own `[providers.local]` (their server, not
 * quail's to start).
 */
export function managedLocal(config: Config, model: string): LocalServer | undefined {
  if (!model.startsWith('local/')) return undefined;
  const p = config.providers.local;
  if (p?.kind !== 'llama-server' || p.baseUrl?.replace(/\/+$/, '') !== localBaseUrl(config.local.port))
    return undefined;
  return config.local;
}

/** Where a started llama-server writes its output, appended run after run. */
export { llamaLogPath } from '../llm/llamalog';

/** Folders searched after PATH: Homebrew's, for a quail started by an app with a short PATH. */
const BREW_DIRS = ['/opt/homebrew/bin', '/usr/local/bin'];

/**
 * The `llama-server` binary on PATH (or in Homebrew's folders), or undefined. Relative PATH entries and the folders
 * that a command in the sandbox may write (`node_modules/.bin`, `.venv/bin`) are skipped (installedProgram): neither a
 * repo nor a command may plant the server quail starts.
 */
export const findLlamaServer = (extraDirs: string[] = BREW_DIRS): string | undefined =>
  installedProgram('llama-server', { also: extraDirs });

/**
 * What `GET /health` says: ready, still loading the model (503), or nothing answering as llama-server would. A
 * router answers 200 as soon as it listens (about 3 s after start, having read the folder), whatever its models are
 * doing: a model's load shows in `/v1/models` instead (src/models/local.ts). 'loading' is a single-model server.
 */
export type LlamaHealth = 'ok' | 'loading' | 'down';

export async function llamaHealth(port: number, timeoutMs = 2000): Promise<LlamaHealth> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(timeoutMs) });
    await res.body?.cancel();
    if (res.ok) {
      noteServerSeen(localAddress(port));
      return 'ok';
    }
    return res.status === 503 ? 'loading' : 'down';
  } catch {
    return 'down';
  }
}

/**
 * Whether nothing on `port` can have a model in memory: nothing listens there, or it is no llama-server. One that is too
 * slow to answer is there: it may be busy with the unload it was asked for.
 */
export async function isGone(port: number, timeoutMs = 2000): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(timeoutMs) });
    await res.body?.cancel();
    return !res.ok && res.status !== 503;
  } catch (e) {
    return (e as Error).name !== 'TimeoutError';
  }
}

/** llamaHealth after a pause of `ms`: one look of a wait that asks until the server is ready. */
export async function llamaHealthIn(ms: number, port: number): Promise<LlamaHealth> {
  await new Promise((r) => setTimeout(r, ms));
  return llamaHealth(port);
}

/** Whether `[local] args` set `--slot-save-path` themselves: then the files are theirs, not quail's to manage. */
export const choosesSlotSavePath = (args: string[]) => args.some((a) => /^--slot-save-path(=|$)/.test(a));

/**
 * Whether quail starts its llama-server with its own slot folder (slotsDir), where src/llm/slotcache.ts saves and
 * restores prompt caches: `[local] slotCache` on, and `[local] args` not choosing a folder of their own.
 */
export function ownsSlotFolder(local: Pick<LocalServer, 'slotCache' | 'args'>): boolean {
  return local.slotCache && !choosesSlotSavePath(local.args);
}

/**
 * The arguments quail starts llama-server with: router mode on the models folder, bound to this machine only, then
 * `[local] args`. `--models-max 1` keeps one model in memory: on the 48 GB Mac the 35B leaves no room for a second,
 * so asking for another unloads it first. The router passes the model arguments in `[local] args` (`-np`,
 * `--jinja`, `-ngl`) on to the server it starts for each model, which it shows in `/v1/models` as
 * `--parallel 1 --jinja --n-gpu-layers 99`, plus `--ctx-size` and `--flash-attn` from the preset; `--host` and
 * `--port` stay its own (each model's server gets a free port on 127.0.0.1). No `--mmproj`: the router gives a model
 * the vision projector in its folder by itself (src/models/local.ts). `preset` is the `--models-preset` file from
 * writeModelsPreset, when there is one. With `[local] slotCache`, `--slot-save-path` (which the router passes on to
 * each model's server) lets a session save and restore its prompt cache (src/llm/slotcache.ts).
 */
export function llamaServerArgv(local: LocalServer, preset?: string): string[] {
  return [
    '--models-dir',
    modelsFolderPath(local),
    '--models-max',
    '1',
    '--host',
    '127.0.0.1',
    '--port',
    String(local.port),
    ...(preset ? ['--models-preset', preset] : []),
    ...(ownsSlotFolder(local) ? ['--slot-save-path', slotsDir()] : []),
    ...local.args,
  ];
}

/**
 * Characters that would end a section name or start a key, value or comment in the preset INI. A model id with one
 * gets no section: it runs with the global settings rather than risk the file saying something else.
 */
const INI_UNSAFE = /[[\]=;#\r\n]/;

/** Whether the preset INI can hold a section for the model `id`. */
export const iniSafe = (id: string) => Boolean(id) && id === id.trim() && !INI_UNSAFE.test(id);

/**
 * The context window quail's llama-server gives every model, through the preset's `[*]` section rather than `-c` in
 * `[local] args`: a flag on the router's command line would win over a model's own `ctx-size` (NO_FLASH_ATTN_CTX).
 * The 128k window is the setup measured on the 48 GB Mac (docs/performance.md).
 */
export const LOCAL_CTX_SIZE = 131072;

/** What the models preset sets: the global flash attention switch and the models that get their own keys. */
export interface ModelsPreset {
  /** Write `flash-attn = on` for every model (`[*]`) and `off` for each of `noFlashAttnIds`. */
  flashAttn: boolean;
  /**
   * Write `ctx-size = <ctxSize>` for every model (`[*]`), and the smaller NO_FLASH_ATTN_CTX for each of
   * `noFlashAttnIds` that runs with flash attention off. Undefined when `[local] args` choose the window themselves.
   */
  ctxSize?: number;
  /** Models with MTP layers, which get `spec-type = draft-mtp`. */
  mtpIds: string[];
  /** Models whose architecture Metal has no flash-attention kernel for (NO_FLASH_ATTN_ARCHS, src/models/local.ts). */
  noFlashAttnIds: string[];
  /** Qwen4 models, which get QWEN4_PRESET_LINES: on-demand embeddings and the recommended sampling defaults. */
  qwen4Ids: string[];
  /** The windows and prompt batches the owner set for single models (/tune), in place of any of the above. */
  ctxSizes?: [id: string, value: number][];
  batchSizes?: [id: string, value: number][];
}

/**
 * The `--models-preset` INI, or undefined when there is nothing to write. The router adds a section's keys (long flag
 * names without dashes) to the arguments of that model's server; `[*]` applies to every model and a model's own
 * section overrides it. A flag on the router's own command line wins over both, which is why flash attention isn't in
 * the default `[local] args`: the preset could not turn it off for one model.
 *
 * MTP drafting is per model because a model without MTP layers fails to load with the flag ("context type MTP
 * requested but model doesn't contain MTP layers"). Measured on the 48 GB Mac: Qwen3.8-27B Q6_K went from 11 to
 * 20–23 tok/s and Ornith-1.5-35B-A3B from 85 to 88–108, prefill unchanged; draft length 2 was slower and 4 no better,
 * so llama.cpp's default of 3 stays.
 */
export function modelsPresetIni({
  flashAttn,
  ctxSize,
  mtpIds,
  noFlashAttnIds,
  qwen4Ids,
  ctxSizes = [],
  batchSizes = [],
}: ModelsPreset): string | undefined {
  // Each model's lines by key, so a value the owner set takes the place of quail's own for the same key.
  const keys = new Map<string, Map<string, string>>();
  const add = (id: string, line: string) => {
    if (iniSafe(id)) keys.set(id, (keys.get(id) ?? new Map<string, string>()).set(line.split(' = ', 1)[0], line));
  };
  for (const id of mtpIds) add(id, 'spec-type = draft-mtp');
  if (flashAttn)
    for (const id of noFlashAttnIds) {
      add(id, 'flash-attn = off');
      if (ctxSize) add(id, `ctx-size = ${Math.min(ctxSize, NO_FLASH_ATTN_CTX)}`);
    }
  for (const id of qwen4Ids) for (const line of QWEN4_PRESET_LINES) add(id, line);
  for (const [id, value] of ctxSizes) add(id, `ctx-size = ${value}`);
  for (const [id, value] of batchSizes) add(id, `ubatch-size = ${value}`);
  const sections = [...keys].map(([id, lines]) => `[${id}]\n${[...lines.values()].join('\n')}\n`);
  const all = [...(flashAttn ? ['flash-attn = on'] : []), ...(ctxSize ? [`ctx-size = ${ctxSize}`] : [])];
  if (all.length) sections.unshift(`[*]\n${all.join('\n')}\n`);
  return sections.length ? sections.join('\n') : undefined;
}

/** Whether `[local] args` pick a speculative decoding type themselves (`--spec-type x` or `--spec-type=x`). */
const choosesSpecType = (args: string[]) => args.some((a) => /^--?spec-type(=|$)/.test(a));

/** Whether `[local] args` set flash attention themselves (`-fa x`, `--flash-attn x`, or either with `=x`). */
export const choosesFlashAttn = (args: string[]) => args.some((a) => /^(-fa|--flash-attn)(=|$)/.test(a));

/** Whether `[local] args` set the context window themselves (`-c x`, `--ctx-size x`, or either with `=x`). */
export const choosesCtxSize = (args: string[]) => args.some((a) => /^(-c|--ctx-size)(=|$)/.test(a));

/** Whether `[local] args` set the physical batch themselves (`-ub x`, `--ubatch-size x`, or either with `=x`). */
export const choosesBatchSize = (args: string[]) => args.some((a) => /^(-ub|--ubatch-size)(=|$)/.test(a));

/**
 * Write the models preset for the folder into the data folder and return its path; undefined when there is nothing to
 * write. Where `[local] args` choose `--spec-type`, flash attention, the context window or the physical batch
 * themselves, their choice wins over quail's and over the ones /tune saved.
 */
export function writeModelsPreset(local: LocalServer): string | undefined {
  const dir = modelsFolderPath(local);
  const flashAttn = !choosesFlashAttn(local.args);
  const ini = modelsPresetIni({
    flashAttn,
    ctxSize: choosesCtxSize(local.args) ? undefined : LOCAL_CTX_SIZE,
    mtpIds: choosesSpecType(local.args) ? [] : mtpModelIds(dir),
    noFlashAttnIds: flashAttn ? noFlashAttnModelIds(dir) : [],
    qwen4Ids: qwen4ModelIds(dir),
    ctxSizes: choosesCtxSize(local.args) ? [] : tunedInFolder(local, tunedCtxSize),
    batchSizes: choosesBatchSize(local.args) ? [] : tunedInFolder(local, tunedBatchSize),
  });
  const path = join(dataDir(), 'llama-models.ini');
  if (!ini) {
    // A running server was started with the file and reads it again (reloadTuned): it must not find the old values.
    if (existsSync(path)) writePrivateFile(path, '');
    return undefined;
  }
  writePrivateFile(path, ini);
  return path;
}

/** A start that failed; the message says what to do. */
export class LlamaStartError extends Error {}

export interface LlamaStartOptions {
  /** Finds the binary (default: findLlamaServer). Tests return a script, or nothing. */
  findBin?: () => string | undefined;
  /** Tests pass a fake that serves /health instead of running a process. */
  spawn?: (bin: string, args: string[], opts: SpawnOptions) => ChildProcess;
  /** How long to wait for /health. A cold 21 GB load from disk takes about a minute. */
  timeoutMs?: number;
  pollMs?: number;
  /** Ends the wait, and not the start: the next message that needs the server waits for the same one. */
  signal?: AbortSignal;
  /** One progress line. */
  log?: (line: string) => void;
}

/**
 * Make sure `[local]`'s llama-server answers, starting it when nothing does, and wait until it is ready. A server
 * that is already loading (another quail started it) is waited for, not started twice. Throws a LlamaStartError
 * naming the fix: llama-server not installed, the models folder missing, the server stopping (with the end of its
 * log), a single-model server (`-m`) on the port, or no answer in time. Ready means the router listens; the model
 * itself loads on the first request that names it (or loadLocalModel). When `signal` aborts it returns at once, ready
 * or not.
 */
export async function ensureLlamaServer(local: LocalServer, o: LlamaStartOptions = {}): Promise<void> {
  await waitForLlamaServer(local, o);
  if (o.signal?.aborted) return;
  const list = await readModelList(local.port);
  if (list && 'single' in list) throw new LlamaStartError(singleModelMessage(local.port, list.single));
}

/** ensureLlamaServer up to the server answering /health. */
async function waitForLlamaServer(local: LocalServer, o: LlamaStartOptions): Promise<void> {
  const health = await llamaHealth(local.port);
  if (health === 'ok') return;
  const started = Date.now();
  const earlier = running.get(local.port);
  let run = health === 'down' ? (earlier ?? launch(local, o)) : undefined;
  const timeoutMs = o.timeoutMs ?? 180_000;
  while (Date.now() - started < timeoutMs) {
    const now = await untilStopped(o.signal, llamaHealthIn(o.pollMs ?? 500, local.port));
    if (o.signal?.aborted) return;
    if (now === 'ok') {
      o.log?.(`llama-server is ready (${Math.round((Date.now() - started) / 1000)} s)`);
      return;
    }
    // Stopped, and no other server took the port: report why. (Another quail's server loading there is waited for.)
    if (!run?.exit || now !== 'down') continue;
    if (run !== earlier) throw new LlamaStartError(stoppedMessage(run));
    // The earlier one was on its way out, as after a pull that restarts it. Another message may have started it again.
    run = running.get(local.port) ?? launch(local, o);
  }
  throw new LlamaStartError(
    `llama-server didn't become ready within ${Math.round(timeoutMs / 1000)} s. It may still be loading the model; the next run waits for it. Its output is in ${llamaLogPath()}.`,
  );
}

interface Run {
  logFrom: number;
  exit?: string;
}

/**
 * The servers quail started that still run, by port. One takes a few seconds to answer /health, and a message sent
 * then, after Stop ended the wait of the one before, waits for it instead of starting a second.
 */
const running = new Map<number, Run>();

/** Spawn llama-server detached, its output appended to the log. Throws when it can't be started at all. */
function launch(local: LocalServer, o: LlamaStartOptions): Run {
  const bin = (o.findBin ?? findLlamaServer)();
  if (!bin) {
    const why = whyPassedBy('llama-server') ?? "llama-server isn't installed (not on PATH)";
    throw new LlamaStartError(`${why}. ${advice('llamaServer')}`);
  }
  const folder = modelsFolderPath(local);
  if (!existsSync(folder))
    throw new LlamaStartError(
      `The models folder ${local.models} doesn't exist. Put your GGUF models there, or point [local] models in ${configPath()} at the folder that has them.`,
    );
  const logPath = llamaLogPath();
  ensurePrivateDir(dirname(logPath));
  const run: Run = { logFrom: existsSync(logPath) ? statSync(logPath).size : 0 };
  // Created private here, not by the server: its files hold the text of conversations.
  if (ownsSlotFolder(local)) ensurePrivateDir(slotsDir());
  try {
    followTune({ local });
  } catch {
    // A config.toml that doesn't parse right now must not keep the server from starting: it gets what quail last read.
  }
  const argv = llamaServerArgv(local, writeModelsPreset(local));
  const fd = openSync(logPath, 'a', 0o600);
  writeSync(fd, `\n--- quail started llama-server ${new Date().toISOString()}: ${bin} ${argv.join(' ')}\n`);
  o.log?.(`Starting llama-server for the models in ${local.models} on port ${local.port} (log: ${logPath})…`);
  try {
    // Not the project folder: the server outlives this session and shouldn't hold on to it.
    const child = (o.spawn ?? nodeSpawn)(bin, argv, { detached: true, cwd: homedir(), stdio: ['ignore', fd, fd] });
    running.set(local.port, run);
    const ended = (how: string) => {
      run.exit = how;
      if (running.get(local.port) === run) running.delete(local.port);
    };
    child.on('error', (e) => ended(e.message));
    child.on('exit', (code, signal) => ended(signal ? `stopped by ${signal}` : `exit code ${code}`));
    child.unref();
  } finally {
    closeSync(fd);
  }
  return run;
}

/** Why the server stopped, with the last lines it wrote this run. */
function stoppedMessage(run: Run): string {
  const path = llamaLogPath();
  let tail: string[] = [];
  try {
    const text = readFileSync(path).subarray(run.logFrom).toString('utf8');
    tail = text
      .split('\n')
      .filter((l) => l.trim() && !l.startsWith('--- quail started'))
      .slice(-10);
  } catch {}
  const head = `llama-server stopped while starting (${run.exit}).`;
  if (!tail.length) return `${head} It wrote nothing to ${path}.`;
  return [`${head} The last lines of ${path}:`, ...tail.map((l) => `    ${l}`)].join('\n');
}
