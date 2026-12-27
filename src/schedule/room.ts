import { isDeepStrictEqual } from 'node:util';
import type { Config } from '../config';
import { loadedModelsWithin } from '../llm/client';
import { isHosted, remoteModel } from '../llm/providers';
import { checkModelUse, type HeldModel, IN_USE_MINUTES, modelsHeldElsewhere } from '../models/inuse';
import { llamaHealth, managedLocal, readModelList } from '../models/llamastart';
import { runningStartedServers, startableProvider } from '../models/providerstart';

/**
 * Room for a run's model. The Mac holds one large model at a time, and getting one ready stops the server or unloads
 * the model that was there. A scheduled run never does that to a model that is in use in another running quail
 * (src/models/inuse.ts): it waits for a while, and then fails and says so.
 */

/** How long an answer to "what is loaded?" is waited for. */
const LOOK_LIMIT_MS = 2000;

const providerOf = (model: string) => model.slice(0, model.indexOf('/'));

/** What another quail does with a model, as the start of a sentence: that it is in use is said only when it is. */
export const usedElsewhere = ({ model, used }: HeldModel): string =>
  ({
    now: `Another quail is using ${model}`,
    lately: `Another quail used ${model} less than ${IN_USE_MINUTES} minutes ago`,
    unknown: `Another quail may be using ${model}`,
  })[used];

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
  const held = serverInUse(others, startable(config, model)?.name) ?? (await routedInUse(config, others, model));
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

/**
 * Has everything this process asks of a model server wait for room first, from now until the function it returns is
 * called: the owner can load another model while a run goes on. The waits of one run count together. When they are used
 * up, `gaveUp` is told which model it was, and whatever asked fails.
 */
export function waitForRoom(
  config: Config,
  { waitMs, lookMs }: Patience,
  { log, gaveUp }: { log: (line: string) => void; gaveUp: (held: HeldModel) => void },
): () => void {
  let left = waitMs;
  return checkModelUse(async (model, signal) => {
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
      await new Promise((resolve) => setTimeout(resolve, pause));
    }
  });
}

/**
 * `config` with one model for everything a conversation on `model` does on this Mac: another for its searches or its
 * hard steps would push `model` out of memory, or be in memory next to it. Without an embedding model, memories are
 * found by their words. Hosted ones stay, since they take none.
 */
export function withOneModel(config: Config, model: string): Config {
  const kept = (role: string) => !role || isHosted(role);
  const { fast, heavy, agent, embed } = config.models;
  const one = (role: string) => (kept(role) ? role : model);
  const models = { ...config.models, fast: one(fast), heavy: one(heavy), agent: one(agent) };
  return { ...config, models: { ...models, embed: kept(embed) ? embed : '' } };
}
