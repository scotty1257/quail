import type { Config } from '../config';
import { routeModel } from '../config';
import { loadedModelsWithin, unload } from '../llm/client';
import { modelsUsed } from '../llm/modeluse';
import { isHosted, ollamaLoads, remoteModel } from '../llm/providers';
import { isLocalHost } from '../util/http';
import { nameFromId } from '../util/modelname';
import { nameInOneLine } from '../util/text';
import { modelsHeldElsewhere, type UseNow, usedElsewhere, usesNow } from './inuse';
import { askToUnload, inMemory, llamaHealth, managedLocal, readModelList } from './llamastart';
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
}

/** What one part of an unload did. `left` and `failed` are sentences for the owner. */
interface Freed {
  models?: string[];
  servers?: string[];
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
    const why = whyInUse(config); // only now: see unloading.ts
    if (why) throw new ModelInUse(why);
    const parts = await Promise.all([freeRouter(config, o), stopServers(o), freeOllama(config, o)]);
    const [models, servers, left, failed] = (['models', 'servers', 'left', 'failed'] as const).map((key) =>
      parts.flatMap((part) => part[key] ?? []),
    );
    isFreed = models.length + servers.length > 0;
    if (failed.length && !isFreed) throw new Error(failed.join(' '));
    const own = await leftAlone(config, servers, o.model);
    return [whatWasFreed(config, models, servers, left.length + own.length > 0), ...failed, ...left, ...own].join(' ');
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

/** Why the model can't be unloaded now, naming what uses it, or undefined when nothing does. */
function whyInUse(config: Config): string | undefined {
  const here = usesNow().find((use) => isFreedByUnload(config, use.model));
  if (here) return usedHere(here);
  const held = modelsHeldElsewhere().find(({ model, used }) => used !== 'lately' && isFreedByUnload(config, model));
  return held && `${usedElsewhere({ ...held, model: named(held.model) })}. Unload it when that is done.`;
}

function usedHere({ model, by }: UseNow): string {
  const name = named(model);
  if (by === 'load') return `${name} is still loading. Unload it once it has loaded.`;
  if (by === 'request')
    return `A background job, such as a title or a memory, is using ${name}. Try again in a moment.`;
  const { title } = by.conversation;
  const who = title ? `“${inShort(title)}”` : 'A conversation';
  return `${who} is using ${name}. Unload it when that is done, or stop it first.`;
}

/** Whether an unload takes `model` out of memory: one on the owner's own server, or on another computer, stays. */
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

async function freeRouter(config: Config, o: UnloadOptions): Promise<Freed> {
  const port = managedLocal(config, 'local/x')?.port;
  if (port === undefined) return {};
  const list = await readModelList(port);
  if (!list) {
    if ((await llamaHealth(port)) === 'down') return {};
    return { failed: [`llama-server on port ${port} didn't say what it has loaded. Try again in a moment.`] };
  }
  if ('single' in list)
    return { left: [`The llama-server on port ${port} was started with one model, so it is left alone.`] };
  const asked = inMemory(list.router).map((m) => m.id);
  await Promise.all(asked.map((id) => askToUnload(port, id)));
  const { gone, failed } = await whenGone(asked, () => inRouter(port), o);
  return { models: gone.map((id) => `local/${id}`), failed };
}

/** What the router on `port` has in memory: nothing when it is gone, undefined when it doesn't say. */
async function inRouter(port: number): Promise<string[] | undefined> {
  const list = await readModelList(port);
  if (list && 'router' in list) return inMemory(list.router).map((m) => m.id);
  return (await llamaHealth(port)) === 'down' ? [] : undefined;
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

async function stopServers({ goneMs, pollMs }: UnloadOptions): Promise<Freed> {
  const { ended, left } = await endStartedServers({ timeoutMs: goneMs, pollMs });
  return { servers: ended, failed: left.map((name) => `The server for ${name} was told to stop, and still runs.`) };
}

/** Ollama lists an untagged model under ":latest". */
const tagged = (model: string) => (model.includes(':') ? model : `${model}:latest`);

/** Has the Ollama on this Mac unload the models quail uses, as it does before it loads a big one (makeRoomFor). */
async function freeOllama(config: Config, o: UnloadOptions): Promise<Freed> {
  if (!isLocalHost(config.host)) return {};
  const loaded = () => loadedModelsWithin(config.host, 2000);
  const there = (await loaded()) ?? []; // none when it isn't running
  const used = new Set(quailsModels(config).filter(ollamaLoads).map(tagged));
  const own = there.filter((model) => used.has(tagged(model)));
  const others = there.filter((model) => !own.includes(model));
  await Promise.all(own.map((model) => unload(config.host, model)));
  const { gone, failed } = await whenGone(own, loaded, o);
  const names = others.map(named).join(', ');
  return {
    models: gone,
    failed,
    left: names ? [`Ollama also has ${names}, which quail hasn't used, so it is left there.`] : [],
  };
}

/** The models quail is set to use, and those it has used since it started. */
const quailsModels = (config: Config): string[] => [
  ...Object.values(config.models).map((model) => routeModel(config, model)),
  ...modelsUsed(config.host),
];

/** That the conversation's model stays, when it is on a server quail didn't start. */
async function leftAlone(config: Config, stopped: string[], model?: string): Promise<string[]> {
  const provider = model !== undefined && !isHosted(model) && !managedLocal(config, model) && remoteModel(model);
  if (!provider || stopped.includes(provider.provider)) return [];
  const own = startable(config, model);
  if (own && (runningStartedServers().includes(own.name) || (await llamaHealth(own.port)) === 'down')) return [];
  return [`Quail didn't start the server for ${provider.provider}, so it is left alone.`];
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
