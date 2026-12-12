import { type ChildProcess, spawn as nodeSpawn, type SpawnOptions } from 'node:child_process';
import { closeSync, existsSync, openSync, readFileSync, statSync, writeSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import type { Config, LocalServer } from './config';
import { localBaseUrl } from './llm/providers';
import { configPath, dataDir } from './paths';
import { ensurePrivateDir } from './privatefs';

/**
 * quail's own llama-server, the default backend (PLAN.md v0.8): the `[local]` table names the models folder, the port
 * and the arguments, and quail starts the server in the background when a `local/…` model needs it, as it does
 * `ollama serve` for Ollama names. It runs in router mode: one server for every GGUF in the folder, loading the one a
 * request names (`local/<id>`, see src/localmodels.ts) in a child server of its own, one at a time. The server
 * outlives quail, so the loaded model's KV cache stays warm for the next session.
 */

/** `~` or `~/…` from the config, as a real path. */
export function expandHome(p: string): string {
  if (p === '~') return homedir();
  return p.startsWith('~/') ? join(homedir(), p.slice(2)) : p;
}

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
export const llamaLogPath = () => join(dataDir(), 'llama-server.log');

/** Folders searched after PATH: Homebrew's, for a quail started by an app with a short PATH. */
const BREW_DIRS = ['/opt/homebrew/bin', '/usr/local/bin'];

/**
 * The `llama-server` binary on PATH (or in Homebrew's folders), or undefined. Relative PATH entries (`.`,
 * `node_modules/.bin`) are skipped: they resolve against the project folder, and a repo must not be able to plant the
 * server quail starts.
 */
export function findLlamaServer(extraDirs: string[] = BREW_DIRS): string | undefined {
  for (const dir of [...(process.env.PATH ?? '').split(delimiter), ...extraDirs]) {
    const p = join(dir, 'llama-server');
    if (dir && isAbsolute(dir) && existsSync(p)) return p;
  }
  return undefined;
}

/**
 * What `GET /health` says: ready, still loading the model (503), or nothing answering as llama-server would. A
 * router answers 200 as soon as it listens (about 3 s after start, having read the folder), whatever its models are
 * doing: a model's load shows in `/v1/models` instead (src/localmodels.ts). 'loading' is a single-model server.
 */
export type LlamaHealth = 'ok' | 'loading' | 'down';

export async function llamaHealth(port: number, timeoutMs = 2000): Promise<LlamaHealth> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(timeoutMs) });
    await res.body?.cancel();
    if (res.ok) return 'ok';
    return res.status === 503 ? 'loading' : 'down';
  } catch {
    return 'down';
  }
}

/**
 * The arguments quail starts llama-server with: router mode on the models folder, bound to this machine only, then
 * `[local] args`. `--models-max 1` keeps one model in memory: on the 48 GB Mac the 35B leaves no room for a second,
 * so asking for another unloads it first. The router passes the model arguments in `[local] args` (`-c`, `-np`,
 * `-fa`, `--jinja`, `-ngl`) on to the server it starts for each model, which it shows in `/v1/models` as
 * `--ctx-size 131072 --parallel 1 --flash-attn on --jinja --n-gpu-layers 99`; `--host` and `--port` stay its own (each
 * model's server gets a free port on 127.0.0.1).
 */
export function llamaServerArgv(local: LocalServer): string[] {
  return [
    '--models-dir',
    expandHome(local.models),
    '--models-max',
    '1',
    '--host',
    '127.0.0.1',
    '--port',
    String(local.port),
    ...local.args,
  ];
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
  /** One progress line. */
  log?: (line: string) => void;
}

/**
 * Make sure `[local]`'s llama-server answers, starting it when nothing does, and wait until it is ready. A server
 * that is already loading (another quail started it) is waited for, not started twice. Throws a LlamaStartError
 * naming the fix: llama-server not installed, the models folder missing, the server stopping (with the end of its
 * log), or no answer in time. Ready means the router listens; the model itself loads on the first request that
 * names it (or loadLocalModel).
 */
export async function ensureLlamaServer(local: LocalServer, o: LlamaStartOptions = {}): Promise<void> {
  const health = await llamaHealth(local.port);
  if (health === 'ok') return;
  const started = Date.now();
  const run = health === 'down' ? launch(local, o) : undefined;
  const timeoutMs = o.timeoutMs ?? 180_000;
  while (Date.now() - started < timeoutMs) {
    await new Promise((r) => setTimeout(r, o.pollMs ?? 500));
    const now = await llamaHealth(local.port);
    if (now === 'ok') {
      o.log?.(`llama-server is ready (${Math.round((Date.now() - started) / 1000)} s)`);
      return;
    }
    // Stopped, and no other server took the port: report why. (Another quail's server loading there is waited for.)
    if (run?.exit && now === 'down') throw new LlamaStartError(stoppedMessage(run));
  }
  throw new LlamaStartError(
    `llama-server didn't become ready within ${Math.round(timeoutMs / 1000)} s. It may still be loading the model; the next run waits for it. Its output is in ${llamaLogPath()}.`,
  );
}

interface Run {
  logFrom: number;
  exit?: string;
}

/** Spawn llama-server detached, its output appended to the log. Throws when it can't be started at all. */
function launch(local: LocalServer, o: LlamaStartOptions): Run {
  const bin = (o.findBin ?? findLlamaServer)();
  if (!bin)
    throw new LlamaStartError(
      "llama-server isn't installed (not on PATH). Install it with `brew install llama.cpp`, or set [local] start = false and run a server yourself.",
    );
  const folder = expandHome(local.models);
  if (!existsSync(folder))
    throw new LlamaStartError(
      `The models folder ${local.models} doesn't exist. Put your GGUF models there, or point [local] models in ${configPath()} at the folder that has them.`,
    );
  const logPath = llamaLogPath();
  ensurePrivateDir(dirname(logPath));
  const run: Run = { logFrom: existsSync(logPath) ? statSync(logPath).size : 0 };
  const argv = llamaServerArgv(local);
  const fd = openSync(logPath, 'a', 0o600);
  writeSync(fd, `\n--- quail started llama-server ${new Date().toISOString()}: ${bin} ${argv.join(' ')}\n`);
  o.log?.(`Starting llama-server for the models in ${local.models} on port ${local.port} (log: ${logPath})…`);
  try {
    // Not the project folder: the server outlives this session and shouldn't hold on to it.
    const child = (o.spawn ?? nodeSpawn)(bin, argv, { detached: true, cwd: homedir(), stdio: ['ignore', fd, fd] });
    child.on('error', (e) => {
      run.exit = e.message;
    });
    child.on('exit', (code, signal) => {
      run.exit = signal ? `stopped by ${signal}` : `exit code ${code}`;
    });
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
