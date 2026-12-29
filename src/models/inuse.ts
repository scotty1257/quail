import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { isHosted } from '../llm/providers';
import { dataDir } from '../paths';
import { writePrivateFile } from '../privatefs';
import { alive } from '../util/alive';
import { noteLoadedAgain, pastUnload } from './unloading';

/**
 * Which models on this Mac each running quail uses. The Mac holds one large model at a time, and a turn takes the
 * memory from whatever has it, which is right for the owner's own next message and wrong for a scheduled run, which
 * nobody is watching: it looks here first, and leaves a model that is in use alone (src/schedule/room.ts).
 *
 * In use means that a turn, a command or a load runs on it, or that the last one ended less than IN_USE_MINUTES ago:
 * the owner may be reading the answer. After that its place may be taken, since the next message gets it back by
 * itself (test/schedule-idle.test.ts).
 *
 * Each process keeps a file of its own, so none waits for another's. It is written when a use begins or ends, and not
 * for the requests in between.
 */
export const IN_USE_MINUTES = 15;

/** A conversation, which holds a model for the whole of its turn. */
export interface Holder {
  title?: string | null;
}

/** One use of a model by this process: a turn's, or that of a request or a load, which has no `owner`. */
interface Use {
  owner?: Holder;
  model: string;
  /** What it does, when it asks the model nothing. */
  what?: UseFor;
  running: boolean;
  /** When it last ended. */
  ended: number;
}

/** What a process writes. `began` is when it started, since its number is given to another process once it ends. */
interface Note {
  began?: string;
  models: ({ model: string; running: true; makesRoom?: true } | { model: string; ended: number })[];
}

const folder = () => join(dataDir(), 'models-in-use');
const pathOf = (pid: number) => join(folder(), `${pid}.json`);

let uses: Use[] = [];
/** The note as this process last wrote it, and where. */
let written: { path: string; text: string } | undefined;

/** Either side of now: a clock that was set back since would make the use of a moment ago last for hours. */
const isRecent = (ended: number) => Math.abs(Date.now() - ended) < IN_USE_MINUTES * 60_000;

/** `owner`, a conversation of this process, has a turn on `model` now, and on no other. */
export function holdModel(owner: Holder, model: string): void {
  const own = uses.find((use) => use.owner === owner && use.model === model);
  if (own?.running) return;
  endTurns(owner);
  if (own) own.running = true;
  else if (!isHosted(model)) uses.push({ owner, model, running: true, ended: 0 });
  writeNote();
}

/** `owner`'s turn has ended. */
export function restModel(owner: Holder): void {
  endTurns(owner);
  writeNote();
}

function endTurns(owner: Holder): void {
  for (const use of uses)
    if (use.owner === owner && use.running) Object.assign(use, { running: false, ended: Date.now() });
}

/** `owner` is closed, so nobody comes back to its model. */
export function letGoOfModel(owner: Holder): void {
  uses = uses.filter((use) => use.owner !== owner);
  writeNote();
}

/**
 * What a use is for, where that isn't a request: `loading` gets the model into memory, and `making room` has the one
 * before it leave (src/models/providerstart.ts). In between nothing is in memory, and only this says that it is taken.
 */
export type UseFor = 'loading' | 'making room';

/** Something outside a turn begins to use `model`, or a request in one. Returns what ends that. */
export function beginUse(model: string, what?: UseFor): () => void {
  if (isHosted(model)) return () => {};
  const use: Use = { model, what, running: true, ended: 0 };
  uses.push(use);
  writeNote();
  return () => {
    uses = uses.filter((other) => other !== use);
    if (what === 'making room') return writeNote(); // the turn or the load that it is for is noted beside it
    // With a conversation on that model it counts as a use by it, and is forgotten when that is closed.
    const same = uses.filter((other) => other.model === model);
    for (const other of same) if (!other.running) other.ended = Date.now();
    if (!same.length) uses.push({ model, running: false, ended: Date.now() });
    writeNote();
  };
}

/**
 * beginUse, once the owner's unload of the model is over when one is under way (src/models/unloading.ts): asked before
 * that, the model would go in the middle of its answer. It is noted first, so an unload that begins now sees it.
 */
export async function startUse(model: string, signal?: AbortSignal, what?: UseFor): Promise<() => void> {
  const end = beginUse(model, what);
  if (isHosted(model)) return end;
  await pastUnload(signal);
  noteLoadedAgain();
  return end;
}

/** Runs `work`, which uses `model`: a load, say. */
export async function whileUsing<T>(model: string, work: () => Promise<T>, what?: UseFor): Promise<T> {
  const end = await startUse(model, undefined, what);
  try {
    return await work();
  } finally {
    end();
  }
}

/** What uses a model in this process now: a conversation's turn, or else a load or another request outside of one. */
export interface UseNow {
  model: string;
  by: { conversation: Holder } | 'load' | 'request';
}

/** What this process uses now, the conversations first: a turn's own request is noted beside it. */
export function usesNow(): UseNow[] {
  const now = uses.filter((use) => use.running);
  const turns = now.flatMap((use) => (use.owner ? [{ model: use.model, by: { conversation: use.owner } }] : []));
  const others = now.filter((use) => !use.owner);
  return [
    ...turns,
    ...others.map((use) => ({ model: use.model, by: use.what ? ('load' as const) : ('request' as const) })),
  ];
}

/** Writes what this process uses, when that has changed. Never throws: a turn doesn't depend on this. */
function writeNote(): void {
  uses = uses.filter((use) => use.running || isRecent(use.ended));
  try {
    if (!uses.length) {
      removeNote();
      return;
    }
    const path = pathOf(process.pid);
    const text = JSON.stringify({ began: ownStart(), models: notedUses() } satisfies Note);
    if (written?.path === path && written.text === text) return;
    if (!written) forgetEnded();
    writePrivateFile(path, text);
    written = { path, text };
  } catch {}
}

/** Each model once: running when any use of it is, and whether one makes room for it, or else when the last one ended. */
function notedUses(): Note['models'] {
  return [...new Set(uses.map((use) => use.model))].map((model) => {
    const of = uses.filter((use) => use.model === model);
    const running = of.filter((use) => use.running);
    return running.length
      ? { model, running: true, ...(running.some((use) => use.what === 'making room') ? { makesRoom: true } : {}) }
      : { model, ended: Math.max(...of.map((use) => use.ended)) };
  });
}

function removeNote(): void {
  if (written) rmSync(written.path, { force: true });
  written = undefined;
}

/** Forgets what this process used (for test isolation). */
export function forgetUses(): void {
  uses = [];
  written = undefined;
}

// A process that is killed leaves its file behind, which the others see is nobody's.
process.once('exit', removeNote);

/** A model that another quail uses `now`, used `lately` (IN_USE_MINUTES), or has a new note of that doesn't say when. */
export interface HeldModel {
  model: string;
  used: 'now' | 'lately' | 'unknown';
  /** That quail waits for another model to leave the memory, which this one takes then. */
  makesRoom?: true;
}

/** What another quail does with a model, as the start of a sentence: that it is in use is said only when it is. */
export const usedElsewhere = ({ model, used }: HeldModel): string =>
  ({
    now: `Another quail is using ${model}`,
    lately: `Another quail used ${model} less than ${IN_USE_MINUTES} minutes ago`,
    unknown: `Another quail may be using ${model}`,
  })[used];

/** The models in use in the other running quails, those that are used now first. */
export function modelsHeldElsewhere(): HeldModel[] {
  const held = notedPids().flatMap((pid) => (pid === process.pid ? [] : heldBy(pid)));
  return [...held.filter(({ used }) => used === 'now'), ...held.filter(({ used }) => used !== 'now')];
}

function heldBy(pid: number): HeldModel[] {
  const { began, models } = readNote(pid);
  if (!Array.isArray(models) || !alive(pid)) return [];
  const start = typeof began === 'string' ? processStart(pid) : undefined;
  if (start && start !== began) return []; // another process has that number now
  return models.flatMap((noted): HeldModel[] => {
    const used = typeof noted?.model === 'string' ? usedWhen(noted, pid, start !== undefined) : undefined;
    const makesRoom = used === 'now' && 'makesRoom' in noted && noted.makesRoom === true;
    return used ? [{ model: noted.model, used, ...(makesRoom ? { makesRoom } : {}) }] : [];
  });
}

/**
 * When a noted model was used, or undefined when that is long enough ago. A note that doesn't say when, or that may not
 * be from the process with that number (`isIts`), counts from when it was written: it must not hold a model for good.
 */
function usedWhen(
  { running, ended }: { running?: unknown; ended?: unknown },
  pid: number,
  isIts: boolean,
): HeldModel['used'] | undefined {
  if (typeof ended === 'number') return isRecent(ended) ? 'lately' : undefined;
  if (running === true && isIts) return 'now';
  return isRecent(writtenAt(pid)) ? 'unknown' : undefined;
}

const writtenAt = (pid: number): number => statSync(pathOf(pid), { throwIfNoEntry: false })?.mtimeMs ?? 0;

function notedPids(): number[] {
  if (!existsSync(folder())) return [];
  return readdirSync(folder()).flatMap((name) => {
    const pid = /^(\d+)\.json$/.exec(name)?.[1];
    return pid ? [Number(pid)] : [];
  });
}

function readNote(pid: number): { began?: unknown; models?: unknown } {
  try {
    return JSON.parse(readFileSync(pathOf(pid), 'utf8')) ?? {};
  } catch {
    return {};
  }
}

/** Removes the files of processes that have ended. */
function forgetEnded(): void {
  for (const pid of notedPids()) if (!alive(pid)) rmSync(pathOf(pid), { force: true });
}

/** When `pid` started, in words that are the same whoever asks, or undefined when `ps` can't say. */
export function processStart(pid: number): string | undefined {
  try {
    const env = { LC_ALL: 'C', TZ: 'UTC' };
    const said = execFileSync('/bin/ps', ['-o', 'lstart=', '-p', String(pid)], {
      ...{ encoding: 'utf8', env, timeout: 2000 },
      stdio: ['ignore', 'pipe', 'ignore'],
    } as const);
    return said.trim() || undefined;
  } catch {
    return undefined;
  }
}

let start: { at?: string } | undefined;

/** This process's own start, asked for once. */
function ownStart(): string | undefined {
  start ??= { at: processStart(process.pid) };
  return start.at;
}

/** Looks whether `model` may be used now. Resolves when it may, and throws when it may not. */
export type ModelCheck = (model: string, signal?: AbortSignal) => Promise<void>;

let check: ModelCheck | undefined;

/**
 * Has `asked` run before this process starts, stops or asks a model server, whoever wants it to: a turn, a search's
 * plan, a summary. For a run nobody watches, which has no one conversation-wide place to look. Returns what ends it.
 */
export function checkModelUse(asked: ModelCheck): () => void {
  check = asked;
  return () => {
    if (check === asked) check = undefined;
  };
}

/** Called before a model server is started, stopped or asked. Nothing outside a run nobody watches. */
export const beforeModelUse: ModelCheck = async (model, signal) => check?.(model, signal);
