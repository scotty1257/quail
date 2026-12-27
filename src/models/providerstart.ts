import { type ChildProcess, execFileSync, spawn as nodeSpawn, type SpawnOptions } from 'node:child_process';
import { closeSync, existsSync, openSync, readFileSync, statSync, writeSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import type { Config } from '../config';
import { dataDir } from '../paths';
import { ensurePrivateDir, writePrivateFile } from '../privatefs';
import { alive } from '../util/alive';
import { shownAddress } from '../util/http';
import { untilStopped } from '../util/within';
import { beforeModelUse, whileUsing } from './inuse';
import {
  askToUnload,
  expandHome,
  inMemory,
  llamaHealth,
  llamaHealthIn,
  managedLocal,
  readModelList,
} from './llamastart';
import { pastUnload, unloadUnderWay } from './unloading';

/**
 * Servers quail starts for a provider of the user's own (`[providers.<name>] start`), such as a patched llama.cpp
 * build for a model Homebrew's can't load. quail starts one when a turn needs its model and nothing answers on the
 * provider's port, the way it starts `[local]`'s router. The 48 GB Mac holds one large model at a time, so starting
 * one frees the GPU first: the `[local]` router's loaded model is unloaded and the other servers quail started this
 * way are stopped. A turn on a `local/…` model stops them again.
 *
 * Fails closed: a `start` that isn't a list of strings, a binary that isn't an absolute path (after `~`), or a base
 * URL that isn't on this machine is never run. A server is stopped only when its process id still runs the binary
 * quail started; anything else (a reused pid, a `ps` that can't answer) is left alone.
 */

/** A provider quail can start: its name, the port it listens on, and the command line. */
export interface StartableProvider {
  name: string;
  port: number;
  argv: string[];
}

/** A start that failed; the message says what to do. */
export class ProviderStartError extends Error {}

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);

/**
 * The provider `model` names (`<provider>/<id>`) when its `[providers.<name>]` table has a `start` command quail may
 * run, or undefined. Throws a ProviderStartError for a `start` it won't run, so the turn says what to fix rather than
 * failing to connect.
 */
export function startableProvider(config: Config, model: string): StartableProvider | undefined {
  const slash = model.indexOf('/');
  if (slash <= 0) return undefined;
  const name = model.slice(0, slash);
  const p = config.providers[name] as { start?: unknown; baseUrl?: string } | undefined;
  if (!p || p.start === undefined || name === 'local') return undefined;
  const where = `[providers.${name}] start`;
  if (!Array.isArray(p.start) || !p.start.length || !p.start.every((a) => typeof a === 'string' && a))
    throw new ProviderStartError(
      `${where} must be a list of strings, the program first: ["~/bin/llama-server", "-m", …]`,
    );
  const argv = p.start.map((a: string) => expandHome(a));
  if (!isAbsolute(argv[0])) throw new ProviderStartError(`${where} must start with the program's full path (or ~/…)`);
  let url: URL;
  try {
    url = new URL(p.baseUrl ?? '');
  } catch {
    throw new ProviderStartError(`[providers.${name}] baseUrl isn't a URL, so quail won't start its server`);
  }
  const port = Number(url.port);
  if (!LOOPBACK.has(url.hostname) || url.protocol !== 'http:' || !Number.isInteger(port) || port <= 0) {
    // Shown without what can hold a password or key. Without a scheme, `user:password@host` is read as another one.
    const isWeb = url.protocol === 'http:' || url.protocol === 'https:';
    const given = isWeb ? ` (it is ${shownAddress(url.href)})` : '';
    throw new ProviderStartError(
      `[providers.${name}] baseUrl must be http://127.0.0.1:<port>/v1 for quail to start its server${given}`,
    );
  }
  return { name, port, argv };
}

/** The file that remembers the servers quail started: provider name → process id and binary. */
const startedPath = () => join(dataDir(), 'provider-servers.json');

type Started = Record<string, { pid: number; bin: string }>;

function readStarted(): Started {
  try {
    const raw = JSON.parse(readFileSync(startedPath(), 'utf8')) as Record<string, unknown>;
    const out: Started = {};
    for (const [name, v] of Object.entries(raw)) {
      const e = v as { pid?: unknown; bin?: unknown };
      if (Number.isInteger(e?.pid) && (e.pid as number) > 0 && typeof e.bin === 'string')
        out[name] = { pid: e.pid as number, bin: e.bin };
    }
    return out;
  } catch {
    return {};
  }
}

const writeStarted = (s: Started) => writePrivateFile(startedPath(), JSON.stringify(s));

/** What `pid` runs, as `ps` reports it, or undefined when it isn't running or `ps` can't say. */
function processCommand(pid: number): string | undefined {
  try {
    return execFileSync('/bin/ps', ['-o', 'comm=', '-p', String(pid)], { encoding: 'utf8' }).trim() || undefined;
  } catch {
    return undefined;
  }
}

/** The providers whose server quail started and stopStartedServers would stop: its pid still runs that binary. */
export const runningStartedServers = (): string[] =>
  Object.entries(readStarted()).flatMap(([name, { pid, bin }]) => (processCommand(pid) === bin ? [name] : []));

/** Options for the tests: a fake spawn and kill, short waits. */
export interface ProviderStartOptions {
  spawn?: (bin: string, args: string[], opts: SpawnOptions) => ChildProcess;
  /** What a pid runs (default: ps). */
  command?: (pid: number) => string | undefined;
  kill?: (pid: number) => void;
  timeoutMs?: number;
  pollMs?: number;
  /** Ends the wait, and not the start: the next message that needs the server waits for the same one. */
  signal?: AbortSignal;
  log?: (line: string) => void;
}

/** A server quail started: its provider, where its output begins in the log, and how it ended once it has. */
interface Run {
  name: string;
  logFrom: number;
  exit?: string;
}

/**
 * The servers quail started that still run, by port. One takes a while to answer /health, and a message sent then,
 * after Stop ended the wait of the one before, waits for it instead of starting a second.
 */
const running = new Map<number, Run>();

/** The server quail started for `p` that still runs. Another provider's on the same port has another model. */
function startedFor(p: StartableProvider): Run | undefined {
  const run = running.get(p.port);
  return run?.name === p.name ? run : undefined;
}

/**
 * Stop the servers quail started for providers, except `keep`: each is sent SIGTERM when its pid still runs the
 * binary quail started, and forgotten either way. Returns the names it stopped.
 */
export function stopStartedServers(keep?: string, o: ProviderStartOptions = {}): string[] {
  const started = readStarted();
  const stopped: string[] = [];
  let changed = false;
  for (const [name, { pid, bin }] of Object.entries(started)) {
    if (name === keep) continue;
    if ((o.command ?? processCommand)(pid) === bin) {
      try {
        (o.kill ?? ((p) => process.kill(p, 'SIGTERM')))(pid);
        stopped.push(name);
      } catch {}
    }
    delete started[name];
    for (const [port, run] of running) if (run.name === name) running.delete(port);
    changed = true;
  }
  if (changed) writeStarted(started);
  return stopped;
}

/**
 * Tells those of the servers quail started that are `named` (runningStartedServers) to stop, and waits until they have
 * ended, for `timeoutMs` at most. Returns those that did, and those that still run. Such a one is remembered until it
 * has ended: forgotten, it could not be stopped by a second try, and would pass for one that quail didn't start.
 */
export async function endStartedServers(
  named: string[],
  o: ProviderStartOptions = {},
): Promise<{ ended: string[]; left: string[] }> {
  const started = readStarted();
  const runs = ({ pid, bin }: Started[string]) => (o.command ?? processCommand)(pid) === bin;
  const told = named.filter((name) => started[name] && runs(started[name]));
  for (const name of told) {
    try {
      (o.kill ?? ((pid) => process.kill(pid, 'SIGTERM')))(started[name].pid);
    } catch {}
  }
  const until = Date.now() + (o.timeoutMs ?? 15_000);
  // Its number, and not its name: one that is ending has lost that already, and has the memory still.
  const isThere = (name: string) => alive(started[name].pid);
  let left = told.filter(isThere);
  while (left.length && Date.now() < until) {
    await new Promise((resolve) => setTimeout(resolve, o.pollMs ?? 200));
    left = left.filter(isThere);
  }
  const ended = told.filter((name) => !left.includes(name));
  forgetStarted(ended.map((name) => started[name].pid));
  return { ended, left };
}

/** Forgets the servers with these process ids, which have ended. One started since under the same name has another. */
function forgetStarted(pids: number[]): void {
  if (!pids.length) return;
  writeStarted(Object.fromEntries(Object.entries(readStarted()).filter(([, { pid }]) => !pids.includes(pid))));
}

/** Unload whatever quail's `[local]` router has in memory, when it is running. Never throws. */
async function unloadLocalModels(config: Config): Promise<void> {
  const local = managedLocal(config, 'local/x');
  if (!local) return;
  const list = await readModelList(local.port, 1000);
  if (!list || !('router' in list)) return;
  for (const m of inMemory(list.router)) await askToUnload(local.port, m.id);
}

/** Where a started provider server writes its output, appended run after run. */
export const providerLogPath = (name: string) => join(dataDir(), `${name}-server.log`);

/**
 * Make sure the server for `p` answers, starting it when nothing does: first the GPU is freed (the `[local]` router's
 * model unloaded, the other started servers stopped), then the command runs detached from the home folder, its
 * output in providerLogPath. Waits until /health says ready (a 503 while the model loads is waited out). Throws a
 * ProviderStartError naming the log when it stops or doesn't answer in time. When `signal` aborts it returns at once,
 * ready or not.
 */
export async function ensureProviderServer(
  config: Config,
  p: StartableProvider,
  o: ProviderStartOptions = {},
): Promise<void> {
  const health = await llamaHealth(p.port);
  if (health === 'ok') return;
  const earlier = startedFor(p);
  let run = earlier;
  if (health === 'down' && !run) {
    if (!existsSync(p.argv[0]))
      throw new ProviderStartError(
        `[providers.${p.name}] start runs ${p.argv[0]}, which doesn't exist. Build it first.`,
      );
    run = await launchAlone(config, p, o);
  }
  let started = Date.now();
  const timeoutMs = o.timeoutMs ?? 300_000;
  while (Date.now() - started < timeoutMs) {
    const now = await untilStopped(o.signal, llamaHealthIn(o.pollMs ?? 500, p.port));
    if (o.signal?.aborted) return;
    if (now === 'ok') {
      o.log?.(`${p.name} is ready (${Math.round((Date.now() - started) / 1000)} s)`);
      return;
    }
    if (!run?.exit) continue;
    if (run !== earlier) throw new ProviderStartError(stoppedMessage(p.name, run.exit, run.logFrom));
    // The earlier one was on its way out, as after pkill, or stopped by another quail that needs the GPU. Another
    // message may have started it again.
    run = startedFor(p) ?? (await launchAlone(config, p, o));
    started = Date.now();
  }
  throw new ProviderStartError(
    `The server for ${p.name} didn't become ready within ${Math.round(timeoutMs / 1000)} s. Its output is in ${providerLogPath(p.name)}.`,
  );
}

/** Starts the server once nothing else is on the GPU. Returns nothing when `signal` aborted before that. */
async function launchAlone(config: Config, p: StartableProvider, o: ProviderStartOptions): Promise<Run | undefined> {
  await beforeModelUse(`${p.name}/${p.name}`, o.signal);
  stopStartedServers(p.name, o);
  await untilStopped(o.signal, unloadLocalModels(config));
  if (o.signal?.aborted) return undefined;
  // Another conversation may have started it while this one freed the GPU.
  return startedFor(p) ?? launch(p, o);
}

/** Runs the start command detached from the home folder, its output in providerLogPath, and remembers the process. */
function launch(p: StartableProvider, o: ProviderStartOptions): Run {
  const log = providerLogPath(p.name);
  ensurePrivateDir(dirname(log));
  const run: Run = { name: p.name, logFrom: existsSync(log) ? statSync(log).size : 0 };
  const fd = openSync(log, 'a', 0o600);
  writeSync(fd, `\n--- quail started ${p.name} ${new Date().toISOString()}: ${p.argv.join(' ')}\n`);
  o.log?.(`Starting the server for ${p.name} (log: ${log})…`);
  try {
    const child = (o.spawn ?? nodeSpawn)(p.argv[0], p.argv.slice(1), {
      detached: true,
      cwd: homedir(),
      stdio: ['ignore', fd, fd],
    });
    running.set(p.port, run);
    const ended = (how: string) => {
      run.exit = how;
      if (running.get(p.port) === run) running.delete(p.port);
    };
    child.on('error', (e) => ended(e.message));
    child.on('exit', (code, signal) => ended(signal ? `stopped by ${signal}` : `exit code ${code}`));
    child.unref();
    if (child.pid) writeStarted({ ...readStarted(), [p.name]: { pid: child.pid, bin: p.argv[0] } });
  } finally {
    closeSync(fd);
  }
  return run;
}

/** Why the server stopped, with the last lines it wrote this run. */
function stoppedMessage(name: string, exit: string, from: number): string {
  const path = providerLogPath(name);
  let tail: string[] = [];
  try {
    tail = readFileSync(path)
      .subarray(from)
      .toString('utf8')
      .split('\n')
      .filter((l) => l.trim() && !l.startsWith('--- quail started'))
      .slice(-10);
  } catch {}
  const head = `The server for ${name} stopped while starting (${exit}).`;
  if (!tail.length) return `${head} It wrote nothing to ${path}.`;
  return [`${head} The last lines of ${path}:`, ...tail.map((l) => `    ${l}`)].join('\n');
}

/**
 * Get the server for `model` ready before a turn: a provider with `start` is started when it isn't running, and a
 * `local/…` model on quail's router stops the provider servers quail started, so the two don't share the GPU. Yields
 * a line for each thing it does (a start is announced before the wait, which can take a minute), and returns how long
 * a start took in ms, when it made one. Throws a ProviderStartError when a start fails. For a turn that Stop has already
 * ended it does nothing.
 */
export async function* prepareModelServer(
  config: Config,
  model: string,
  o: ProviderStartOptions = {},
): AsyncGenerator<string, number | undefined> {
  // The owner may be unloading: a server that is on its way out still answers.
  await pastUnload(o.signal);
  if (o.signal?.aborted) return;
  if (managedLocal(config, model)) {
    await beforeModelUse(model, o.signal);
    const stopped = stopStartedServers(undefined, o);
    if (stopped.length) yield `Stopped the server for ${stopped.join(', ')} to make room for ${model}`;
    return;
  }
  const p = startableProvider(config, model);
  if (!p || (await untilStopped(o.signal, llamaHealth(p.port))) === 'ok' || o.signal?.aborted) return;
  yield `Starting the server for ${p.name} (log: ${providerLogPath(p.name)})…`;
  const asked = Date.now();
  await whileUsing(model, () => ensureProviderServer(config, p, o), 'loading');
  return Date.now() - asked;
}

/**
 * The model background jobs (grounding, titles, memory) should use: `[models] fast`, unless that would push out the
 * model in use. `inUse` is the model of the session the job belongs to, when there is one.
 *
 * - A server quail started for a provider holds the GPU. Loading the fast model on quail's `[local]` router too would
 *   put two large models in memory and fail both ("Compute error"), so the jobs go to that provider's server instead,
 *   as `<provider>/<provider>`: a llama-server started with `-m` answers whatever model id a request names.
 * - The session's model is on the router as well. The router holds one model, so the fast one would unload it, and the
 *   next message would load it again and read the whole conversation again. On the 48 GB Mac that took a median of 14 s
 *   over 56 such pairs; the same search decision on the model already loaded takes 0.6–0.8 s and keeps the
 *   conversation's cache (2026-12-27). So the job uses the session's model.
 */
export function fastModel(config: Config, inUse?: string): string {
  const fast = config.models.fast;
  if (!managedLocal(config, fast)) return fast;
  // One that the owner is unloading is gone by the time a job gets to ask it (pastUnload).
  for (const [name, { pid }] of Object.entries(readStarted()))
    if (config.providers[name]?.start && alive(pid) && !unloadUnderWay()) return `${name}/${name}`;
  return inUse && managedLocal(config, inUse) ? inUse : fast;
}
