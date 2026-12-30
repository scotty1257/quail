import { AsyncLocalStorage } from 'node:async_hooks';
import { isDeepStrictEqual } from 'node:util';
import { abortableDelay } from '../agent/turn';
import type { Config } from '../config';
import { loadedModelsWithin } from '../llm/client';
import { isHosted, remoteModel } from '../llm/providers';
import { checkModelUse, type HeldModel, modelsHeldElsewhere, usedElsewhere, usesNow } from '../models/inuse';
import { llamaHealth, managedLocal, readModelList } from '../models/llamastart';
import { runningStartedServers, startableProvider } from '../models/providerstart';
import { untilStopped } from '../util/within';

/**
 * Room for a run's model. The Mac holds one large model at a time, and getting one ready stops the server or unloads
 * the model that was there. A scheduled run never does that to a model that is in use in another running quail
 * (src/models/inuse.ts): it waits for a while, and then fails and says so.
 */

/** How long an answer to "what is loaded?" is waited for. */
const LOOK_LIMIT_MS = 2000;

const providerOf = (model: string) => model.slice(0, model.indexOf('/'));

/**
 * The model in use in another quail that `model` would take the place of now, or undefined. llama-server and Ollama
 * don't push out each other's, but share the Mac's memory, and two large models don't fit in that either.
 */
export async function modelInTheWay(config: Config, model: string): Promise<HeldModel | undefined> {
  for (;;) {
    const others = heldByOthers(model);
    const held = await oneInTheWay(config, model, others);
    // A turn can begin while the servers are asked, which takes seconds when one is slow to answer.
    if (held || isDeepStrictEqual(others, heldByOthers(model))) return held;
  }
}

const heldByOthers = (model: string) => modelsHeldElsewhere().filter((held) => held.model !== model);

async function oneInTheWay(config: Config, model: string, others: HeldModel[]): Promise<HeldModel | undefined> {
  if (!others.length || isHosted(model) || (await takesNothing(config, model))) return undefined;
  const held =
    others.find((other) => other.makesRoom) ??
    serverInUse(others, startable(config, model)?.name) ??
    (await routedInUse(config, others, model));
  if (held || (managedLocal(config, model) && (await inRouter(config))?.includes(model))) return held;
  return ollamaInUse(config, others);
}

/** Whether using `model` starts, stops and loads nothing here: it is ready, or its server isn't one quail starts. */
async function takesNothing(config: Config, model: string): Promise<boolean> {
  if (managedLocal(config, model)) return false; // the servers of providers are stopped for one, loaded or not
  const started = startable(config, model);
  if (started) return (await llamaHealth(started.port)) === 'ok';
  return !!remoteModel(model) || (await inOllama(config)).includes(untagged(model));
}

/** The provider quail would start for `model`. A start it refuses stops nothing: getting the model ready says why. */
function startable(config: Config, model: string) {
  try {
    return startableProvider(config, model);
  } catch {
    return undefined;
  }
}

/** One on a server that quail started for a provider, other than `keep`. */
function serverInUse(others: HeldModel[], keep?: string): HeldModel | undefined {
  const servers = runningStartedServers().filter((name) => name !== keep);
  return others.find((held) => servers.includes(providerOf(held.model)));
}

/**
 * One on the `[local]` router, when that has another model than `model` in memory. Which one doesn't matter: the other
 * quail may have a subagent or the heavy model at work just then. A router that doesn't say what it has is busy with it.
 */
async function routedInUse(config: Config, others: HeldModel[], model: string): Promise<HeldModel | undefined> {
  const held = others.find((other) => managedLocal(config, other.model));
  if (!held) return undefined;
  const inMemory = await inRouter(config);
  return !inMemory || inMemory.some((name) => name !== model) ? held : undefined;
}

/** The models the `[local]` router has in memory or loads, or undefined when it doesn't say. */
async function inRouter(config: Config): Promise<string[] | undefined> {
  if ((await llamaHealth(config.local.port)) === 'down') return [];
  const list = await readModelList(config.local.port, LOOK_LIMIT_MS);
  if (!list) return undefined;
  if (!('router' in list)) return [];
  const isIn = (status?: string) => status === 'loaded' || status === 'loading';
  return list.router.flatMap((m) => (isIn(m.status?.value) ? [`local/${m.id}`] : []));
}

const untagged = (model: string) => model.replace(/:latest$/, '');

const inOllama = async (config: Config) => (await loadedModelsWithin(config.host, LOOK_LIMIT_MS))?.map(untagged) ?? [];

/** One that Ollama has in memory. */
async function ollamaInUse(config: Config, others: HeldModel[]): Promise<HeldModel | undefined> {
  const held = others.filter((other) => !remoteModel(other.model));
  if (!held.length) return undefined;
  const loaded = await inOllama(config);
  return held.find((other) => loaded.includes(untagged(other.model)));
}

/** How long a run waits for room, in all, and how often it looks. */
export interface Patience {
  waitMs: number;
  lookMs: number;
}

/** How a run hears that it waits, and that it has waited long enough. */
interface Hears {
  log: (line: string) => void;
  gaveUp: (held: HeldModel) => void;
}

/**
 * Has everything this process asks of a model server wait for room first, from now until the function it returns is
 * called: the owner can load another model while a run goes on. The waits of one run count together. When they are used
 * up, or the run is stopped meanwhile, `gaveUp` is told which model it was, and whatever asked fails. `isOfRun`: whether
 * what asks now belongs to the run, in a process that does other work beside it (inRoom).
 */
export function waitForRoom(
  config: Config,
  { waitMs, lookMs }: Patience,
  { log, gaveUp }: Hears,
  isOfRun: () => boolean = () => true,
): () => void {
  let left = waitMs;
  return checkModelUse(async (model, signal) => {
    if (!isOfRun()) return;
    let told = false;
    for (;;) {
      const held = await modelInTheWay(config, model);
      if (!held) return;
      if (left <= 0 || signal?.aborted) {
        gaveUp(held);
        throw new Error(usedElsewhere(held));
      }
      if (!told) log(`${usedElsewhere(held)}, so this run waits.`);
      told = true;
      const pause = Math.min(lookMs, left);
      left -= pause;
      await abortableDelay(pause, signal ?? NEVER_STOPPED);
    }
  });
}

const NEVER_STOPPED = new AbortController().signal;

/** Set in everything that a run of inRoom asks for, however deep. */
const ofRun = new AsyncLocalStorage<true>();

/** Ends when the runs that asked for room before have left it. */
let lastToLeave: Promise<unknown> = Promise.resolve();

/** Waits until every run that asked before has left. Returns what lets the next one in; rejects when stopped. */
async function takeTurn(signal: AbortSignal): Promise<() => void> {
  const before = lastToLeave;
  let leave = () => {};
  const left = new Promise<void>((resolve) => (leave = resolve));
  lastToLeave = before.then(() => left);
  await untilStopped(signal, before);
  if (signal.aborted) leave();
  signal.throwIfAborted();
  return leave;
}

/** Whether a conversation is answered now by a model on this Mac, in this quail or in another. */
const isAnswering = (): boolean =>
  usesNow().some(({ by }) => typeof by === 'object') || modelsHeldElsewhere().some(({ used }) => used === 'now');

/** Lets an answer that is being written come to its end first, as long as there is patience for it. */
async function afterTheAnswer({ waitMs, lookMs }: Patience, signal: AbortSignal): Promise<void> {
  for (let left = waitMs; left > 0 && isAnswering(); left -= lookMs) {
    await abortableDelay(Math.min(lookMs, left), signal);
    signal.throwIfAborted();
  }
}

/**
 * Does `work`, a run that quail starts itself, on a model on this Mac. One at a time: the server there has a single slot,
 * and two of them would each push the other's conversation out of its cache. It begins when nobody's answer is being
 * written, and everything it asks of a model waits for room as in waitForRoom.
 *
 * The owner's own chats are in the same process (electron/engine-core.ts), and wait for nothing here: what belongs to
 * the run is known by where it was asked from, since a request says nothing of who wants it.
 */
export async function inRoom<T>(
  config: Config,
  patience: Patience,
  { signal, ...hears }: Hears & { signal: AbortSignal },
  work: () => Promise<T>,
): Promise<T> {
  const leave = await takeTurn(signal);
  try {
    await afterTheAnswer(patience, signal);
    const stopWaiting = waitForRoom(config, patience, hears, () => ofRun.getStore() === true);
    try {
      return await ofRun.run(true, work);
    } finally {
      stopWaiting();
    }
  } finally {
    leave();
  }
}

/**
 * `config` with one model for everything a conversation on `model` does on this Mac: another for its searches or its
 * hard steps would push `model` out of memory, or be in memory next to it. Without an embedding model, memories are
 * found by their words. Hosted ones stay, since they take none.
 */
export function withOneModel(config: Config, model: string): Config {
  const kept = (role: string) => !role || isHosted(role);
  const { fast, heavy, agent, assistant, embed } = config.models;
  const one = (role: string) => (kept(role) ? role : model);
  const models = {
    ...config.models,
    fast: one(fast),
    heavy: one(heavy),
    agent: one(agent),
    assistant: one(assistant),
  };
  return { ...config, models: { ...models, embed: kept(embed) ? embed : '' } };
}
