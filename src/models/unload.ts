import type { Config } from '../config';
import { routeModel } from '../config';
import { loadedModelsWithin, unload } from '../llm/client';
import { modelsUsed } from '../llm/modeluse';
import { isHosted, ollamaLoads, remoteModel } from '../llm/providers';
import { isLocalHost } from '../util/http';
import { nameFromId } from '../util/modelname';
import { nameInOneLine } from '../util/text';
import { modelsHeldElsewhere, type UseNow, usedElsewhere, usesNow } from './inuse';
import { askToUnload, inMemory, isWorking, llamaHealth, managedLocal, readModelList } from './llamastart';
import { endStartedServers, runningStartedServers, startableProvider } from './providerstart';
import { beginUnload, unloadUnderWay } from './unloading';

/**
 * Takes the model out of memory on the owner's word (/unload, and Unload in the model list), as another program needs
 * the Mac's memory. It frees what is quail's to manage: the models of the `[local]` router, whoever had it load them,
 * the servers quail started for providers, and the models that quail uses in Ollama. A server that quail didn't start is
 * left alone.
 */

/** Something uses the model now; the message says what. */
export class ModelInUse extends Error {}

export interface UnloadOptions {
  /** The conversation's model: when it runs on a server that quail didn't start, the owner hears that it stays. */
  model?: string;
  /** How long a model or a server gets to go. Shorter than an unload may hold up requests (unloading.ts). */
  goneMs?: number;
  pollMs?: number;
  /** How long the router gets to say whether a model works on something. */
  slotsMs?: number;
  /** Called once it is known that something is loaded, before the wait for it to go. */
  onBegin?: () => void;
}

/** What one part of an unload did. `failed` is sentences for the owner. */
interface Freed {
  models?: string[];
  servers?: string[];
  failed: string[];
}

/** What a server has in memory that an unload frees, and sentences on what it leaves there and what went wrong. */
interface InMemory {
  models: string[];
  left?: string[];
  failed?: string[];
}

/**
 * Unloads the model and resolves to the sentence to show. Throws with one: a ModelInUse when something uses the model,
 * which would lose its answer, and another error when nothing could be freed. What asks a model meanwhile waits, and
 * loads it again (startUse).
 */
export async function unloadModels(config: Config, o: UnloadOptions = {}): Promise<string> {
  if (unloadUnderWay()) throw new Error('The model is already being unloaded.');
  const end = beginUnload();
  let isFreed = false;
  try {
    // What is looked at here is what is stopped below, also when these settings no longer start it.
    const running = runningStartedServers();
    const why = whyInUse(config, running); // only now: see unloading.ts
    if (why) throw new ModelInUse(why);
    const port = managedLocal(config, 'local/x')?.port;
    const [router, ollama] = await Promise.all([inRouter(port), inOllama(config)]);
    if (router.models.length + running.length + ollama.models.length) o.onBegin?.();
    const busy = await workingInRouter(router.models, port, o);
    if (busy) throw new ModelInUse(`Something is using ${named(busy)}. Unload it when that is done.`);

    const parts = await Promise.all([
      freeRouter(router.models, port, o),
      stopServers(running, o),
      freeOllama(config, ollama.models, o),
    ]);
    const models = parts.flatMap((part) => part.models ?? []);
    const servers = parts.flatMap((part) => part.servers ?? []);
    const failed = [...(router.failed ?? []), ...parts.flatMap((part) => part.failed)];
    isFreed = models.length + servers.length > 0;
    if (failed.length && !isFreed) throw new Error(failed.join(' '));
    const left = [...(router.left ?? []), ...(ollama.left ?? []), ...(await leftAlone(config, servers, o.model))];
    return [whatWasFreed(config, models, servers, left.length > 0), ...failed, ...left].join(' ');
  } finally {
    end(isFreed);
  }
}

/** The longest name shown. */
const NAME_MAX = 60;

/** A model's name as the owner would say it. Ids come from servers and other quails' notes, so it is kept to a line. */
const named = (model: string): string => inShort(nameFromId(model));

const inShort = (name: string): string => {
  const line = nameInOneLine(name.trim());
  return line.length > NAME_MAX ? `${line.slice(0, NAME_MAX - 1)}…` : line;
};

/** Why the model can't be unloaded now, naming what uses it, or undefined when no quail does. */
function whyInUse(config: Config, running: string[]): string | undefined {
  const isFreed = (model: string) => running.includes(model.split('/')[0]) || isFreedByUnload(config, model);
  const here = usesNow().find((use) => isFreed(use.model));
  if (here) return usedHere(here);
  const held = modelsHeldElsewhere().find(({ model, used }) => used !== 'lately' && isFreed(model));
  return held && `${usedElsewhere({ ...held, model: named(held.model) })}. Unload it when that is done.`;
}

function usedHere({ model, by }: UseNow): string {
  const name = named(model);
  if (by === 'load') return `${name} is still loading. Unload it once it has loaded.`;
  if (by === 'request') return `A background job, such as saving a memory, is using ${name}. Try again in a moment.`;
  const { title } = by.conversation;
  const who = title ? `“${inShort(title)}”` : 'A conversation';
  return `${who} is using ${name}. Unload it when that is done, or stop it first.`;
}

/**
 * Whether an unload takes `model` out of memory, going by the settings: one on the owner's own server, or on another
 * computer, stays.
 */
const isFreedByUnload = (config: Config, model: string): boolean =>
  !!managedLocal(config, model) || !!startable(config, model) || (ollamaLoads(model) && isLocalHost(config.host));

/** The provider whose server quail starts for `model`. It starts none that it refuses to, so it stops none. */
function startable(config: Config, model: string) {
  try {
    return startableProvider(config, model);
  } catch {
    return undefined;
  }
}

/** What quail's router on `port` has in memory, whoever had it load that. */
async function inRouter(port: number | undefined): Promise<InMemory> {
  if (port === undefined) return { models: [] };
  const list = await readModelList(port);
  if (!list) {
    if ((await llamaHealth(port)) === 'down') return { models: [] };
    return {
      models: [],
      failed: [`llama-server on port ${port} didn't say what it has loaded. Try again in a moment.`],
    };
  }
  if ('single' in list)
    return {
      models: [],
      left: [`The llama-server on port ${port} was started with one model, so it is left alone.`],
    };
  return { models: inMemory(list.router).map((m) => m.id) };
}

/**
 * The model of the router's that works on something, when one does. No quail uses it by now, but a program that quail
 * knows nothing of may be answering on it: the owner can run the router themself, and others can ask quail's.
 */
async function workingInRouter(models: string[], port = 0, { slotsMs }: UnloadOptions): Promise<string | undefined> {
  const working = await Promise.all(models.map((id) => isWorking(port, id, slotsMs)));
  return models.find((_, i) => working[i]);
}

async function freeRouter(asked: string[], port = 0, o: UnloadOptions): Promise<Freed> {
  await Promise.all(asked.map((id) => askToUnload(port, id)));
  // Nothing is there once the router is gone. One that doesn't say may have it still.
  const there = async () => {
    const { models, failed } = await inRouter(port);
    return failed ? undefined : models;
  };
  const { gone, failed } = await whenGone(asked, there, o);
  return { models: gone.map((id) => `local/${id}`), failed };
}

/**
 * Waits until none of the models `asked` to unload is `there` any more. A server says yes before the model is gone, and
 * one that doesn't say what it has may have it still.
 */
async function whenGone(
  asked: string[],
  there: () => Promise<string[] | undefined>,
  { goneMs = 15_000, pollMs = 100 }: UnloadOptions,
): Promise<{ gone: string[]; failed: string[] }> {
  const until = Date.now() + goneMs;
  let left = asked;
  while (left.length) {
    const now = await there();
    if (now) left = left.filter((id) => now.includes(id));
    if (!left.length || Date.now() >= until) break;
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
  return {
    gone: asked.filter((id) => !left.includes(id)),
    failed: left.map((id) => `${named(id)} didn't unload. Try again in a moment.`),
  };
}

async function stopServers(running: string[], { goneMs, pollMs }: UnloadOptions): Promise<Freed> {
  const { ended, left } = await endStartedServers(running, { timeoutMs: goneMs, pollMs });
  const failed = left.map((name) => `The server for ${name} was told to stop, and still runs. Try again in a moment.`);
  return { servers: ended, failed };
}

/** Ollama lists an untagged model under ":latest". */
const tagged = (model: string) => (model.includes(':') ? model : `${model}:latest`);

/** The models of the Ollama on this Mac that quail uses. The others may be another program's. */
async function inOllama(config: Config): Promise<InMemory> {
  if (!isLocalHost(config.host)) return { models: [] };
  const there = (await loadedInOllama(config)) ?? []; // none when it isn't running
  const quails = [...quailsModels(config), ...modelsHeldElsewhere().map(({ model }) => model)];
  const used = new Set(quails.filter(ollamaLoads).map(tagged));
  const models = there.filter((model) => used.has(tagged(model)));
  const others = there.filter((model) => !models.includes(model)).map(named);
  if (!others.length) return { models };
  const stay = others.length === 1 ? 'it is' : 'they are';
  return {
    models,
    left: [`Ollama also has ${listed(others)}, which quail isn't set to use, so ${stay} left there.`],
  };
}

const loadedInOllama = (config: Config) => loadedModelsWithin(config.host, 2000);

/** How long Ollama gets to unload a model, as when a turn makes room (makeRoomFor): it may never answer. */
const OLLAMA_LIMIT_MS = 10_000;

/** Has Ollama unload the models `asked`, as it does before it loads a big one (makeRoomFor). */
async function freeOllama(config: Config, asked: string[], o: UnloadOptions): Promise<Freed> {
  const goneMs = o.goneMs ?? OLLAMA_LIMIT_MS;
  const answered = Promise.all(asked.map((model) => unload(config.host, model, goneMs)));
  const { gone, failed } = await whenGone(asked, () => loadedInOllama(config), { ...o, goneMs });
  // A request that is still out could unload the model that the next message loads.
  await answered;
  return { models: gone, failed };
}

/** The models quail is set to use, and those it has used since it started. */
const quailsModels = (config: Config): string[] => [
  ...Object.values(config.models).map((model) => routeModel(config, model)),
  ...modelsUsed(config.host),
];

/** That the conversation's model stays, when it is on a server quail didn't start. */
async function leftAlone(config: Config, stopped: string[], model?: string): Promise<string[]> {
  if (model === undefined || isHosted(model) || managedLocal(config, model)) return [];
  const provider = remoteModel(model)?.provider;
  if (!provider || stopped.includes(provider) || runningStartedServers().includes(provider)) return [];
  const own = startable(config, model);
  if (own && (await llamaHealth(own.port)) === 'down') return [];
  return [`Quail didn't start the server for ${provider}, so it is left alone.`];
}

/** What is out of memory now, and what the next message does about it. */
function whatWasFreed(config: Config, models: string[], servers: string[], hasMore: boolean): string {
  if (!models.length && !servers.length)
    return hasMore ? 'No model is loaded that quail can unload.' : 'No model is loaded.';
  const are = (names: string[]) => (names.length === 1 ? 'is' : 'are');
  const freed = [
    ...(models.length ? [`${listed(models.map(named))} ${are(models)} unloaded.`] : []),
    ...servers.map((name) => `The server for ${name} is stopped.`),
  ];
  return [...freed, whatIsNext(config, models, servers)].join(' ');
}

function whatIsNext(config: Config, models: string[], servers: string[]): string {
  if (!models.length && servers.length === 1) return 'Your next message to it starts it again.';
  const used = [...quailsModels(config), ...modelsUsed(remoteModel('local/x')?.baseUrl ?? '')];
  const isTheOne = models.length === 1 && !servers.length && used.some((model) => tagged(model) === tagged(models[0]));
  return isTheOne ? 'Your next message loads it again.' : 'Your next message loads the model it needs.';
}

const listed = (names: string[]) =>
  names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
