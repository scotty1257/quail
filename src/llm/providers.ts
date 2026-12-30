import { storedKey } from '../config/credentials';
import type { RequestCost } from '../util/cost';
import { isLocalHost } from '../util/http';
import { BackendError } from './backend';

/**
 * OpenAI-compatible providers, hosted or on this machine. A model named `<provider>/<model>` (e.g.
 * `local/ornith-35b-gguf` or `openrouter/nousresearch/hermes-4-405b`) is sent to that provider; every other model name
 * goes to Ollama.
 */
export interface Provider {
  /** "openai" (default): any OpenAI-compatible API. "llama-server": llama.cpp's server, with exact cache counters. */
  kind?: 'openai' | 'llama-server';
  /** OpenAI-compatible base URL, up to and including /v1. */
  baseUrl: string;
  /** The key itself. Prefer `apiKeyEnv` so the key stays out of the config file. */
  apiKey?: string;
  /** Environment variable that holds the key. */
  apiKeyEnv?: string;
  /** Models offered in the /model picker (any other id can still be typed: /model openrouter/<id>). */
  models?: string[];
  /** Extra request headers. */
  headers?: Record<string, string>;
  /** Extra fields merged into every request body, e.g. { cache_prompt = true } for llama.cpp's server. */
  body?: Record<string, unknown>;
  /**
   * The command that starts this provider's server on this machine, program first (`~` expanded), run when a turn
   * needs one of its models and nothing answers at baseUrl (src/models/providerstart.ts).
   */
  start?: string[];
}

/** The port quail's own llama-server listens on unless `[local] port` says otherwise. */
export const DEFAULT_LOCAL_PORT = 8080;

/** The base URL of quail's own llama-server on `port` (always this machine: quail starts it). */
export const localBaseUrl = (port: number) => `http://127.0.0.1:${port}/v1`;

/**
 * The built-in `local` provider: the llama-server quail starts from the `[local]` table (src/models/llamastart.ts). A user's
 * own `[providers.local]` replaces it whole (loadConfig).
 */
export const localProvider = (port: number): Provider => ({ kind: 'llama-server', baseUrl: localBaseUrl(port) });

export const DEFAULT_PROVIDERS: Record<string, Provider> = {
  local: localProvider(DEFAULT_LOCAL_PORT),
  openrouter: {
    baseUrl: 'https://openrouter.ai/api/v1',
    apiKeyEnv: 'OPENROUTER_API_KEY',
    models: ['nousresearch/hermes-4-405b'],
    headers: { 'X-Title': 'quail' },
  },
  nous: {
    baseUrl: 'https://inference-api.nousresearch.com/v1',
    apiKeyEnv: 'NOUS_API_KEY',
    models: ['Hermes-4-405B', 'Hermes-4-70B'],
  },
  // NVIDIA NIM (build.nvidia.com): a free development quota. The catalog is in /model once a key is set.
  nvidia: {
    baseUrl: 'https://integrate.api.nvidia.com/v1',
    apiKeyEnv: 'NVIDIA_API_KEY',
    models: ['nvidia/nemotron-3.5-bolt-e4b'],
  },
};

/** Where to create a key, shown by `quail setup <provider>` and `/connect`. */
export const KEY_PAGES: Record<string, string> = {
  openrouter: 'https://openrouter.ai/settings/keys',
  nvidia: 'https://build.nvidia.com/settings/api-keys',
};

let providers: Record<string, Provider> = DEFAULT_PROVIDERS;

/** Called by loadConfig with the merged [providers] table. */
export function setProviders(p: Record<string, Provider>) {
  providers = p;
}

/** The provider of this name as the config has it; undefined when there is none. */
export const providerNamed = (name: string): Provider | undefined =>
  Object.hasOwn(providers, name) ? providers[name] : undefined;

/** How a key's variable is named (OPENROUTER_API_KEY). Keys have small letters or a dash, or have no underscore. */
const KEY_VARIABLE = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/;

/**
 * The provider's `apiKeyEnv`, to show the owner; undefined when there is none, or when it doesn't look like a
 * variable's name. A key pasted there by mistake would be shown on a page and saved with the conversation.
 */
export const keyVariable = (p: Provider): string | undefined =>
  p.apiKeyEnv && KEY_VARIABLE.test(p.apiKeyEnv) ? p.apiKeyEnv : undefined;

export interface RemoteModel {
  provider: string;
  kind: 'openai' | 'llama-server';
  /** The id the provider's API expects (without the `<provider>/` prefix). */
  id: string;
  baseUrl: string;
  apiKey: string | undefined;
  keyHint: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

/** Resolve `openrouter/x/y` → provider `openrouter`, id `x/y`. Undefined for Ollama models. */
export function remoteModel(model: string): RemoteModel | undefined {
  const slash = model.indexOf('/');
  if (slash <= 0) return undefined;
  const name = model.slice(0, slash);
  const p = providers[name];
  if (!p?.baseUrl) return undefined;
  const variable = keyVariable(p);
  return {
    provider: name,
    kind: p.kind === 'llama-server' ? 'llama-server' : 'openai',
    id: model.slice(slash + 1),
    baseUrl: p.baseUrl.replace(/\/+$/, ''),
    // Config, then the environment, then a key saved with `quail setup <provider>` / `/connect`.
    apiKey: p.apiKey || (p.apiKeyEnv ? process.env[p.apiKeyEnv] : undefined) || storedKey(name) || undefined,
    keyHint: variable ? `quail setup ${name} (or export ${variable}=…)` : `quail setup ${name}`,
    headers: p.headers ?? {},
    body: p.body ?? {},
  };
}

/**
 * Whether `model` gets the reasoning of its replies back as it came (ChatRequest.ownReasoning): only what is asked
 * through OpenRouter. Asked for every message of a request, so it doesn't look up a key as remoteModel does.
 */
export const takesReasoningBack = (model: string): boolean =>
  model.startsWith('openrouter/') && !!providers.openrouter?.baseUrl;

/**
 * Whether a request to this provider would be refused for want of a key. llama.cpp's server and any server on this
 * machine (e.g. `mlx_lm.server` on 127.0.0.1) run without one; a hosted provider needs one.
 */
export function missingKey(r: RemoteModel): boolean {
  return !r.apiKey && r.kind !== 'llama-server' && !isLocalHost(r.baseUrl);
}

export const isRemote = (model: string) => remoteModel(model) !== undefined;

/**
 * The provider behind `model` when it runs elsewhere: a `<provider>/<id>` model that is neither llama.cpp's server nor
 * on this machine. Undefined for Ollama, `local/…` and any provider on a local host.
 */
export function hostedModel(model: string): RemoteModel | undefined {
  const r = remoteModel(model);
  return r && isElsewhere(r) ? r : undefined;
}

/** Whether a provider is neither llama.cpp's server nor on this machine, so its requests may cost money. */
export const isElsewhere = (r: RemoteModel) => r.kind !== 'llama-server' && !isLocalHost(r.baseUrl);

/** The cost of a request to `model` that was given up before its provider could say: unknown, or none when local. */
export const unsaidCost = (model: string): RequestCost => (hostedModel(model) ? { costUnknown: true } : {});

/**
 * What a request to `model` cost that ended in the error `e`: what the error says, or unknown when the owner `stopped`
 * a hosted one, whose provider may charge for what it had done by then.
 */
export const costOfFailed = (e: unknown, model: string, stopped: boolean): RequestCost =>
  (e instanceof BackendError ? e.cost : undefined) ?? (stopped ? unsaidCost(model) : {});

/** The tag of a model that runs in Ollama's cloud: `gpt-oss:cloud`, `qwen3-vl:235b-cloud`. */
const CLOUD_TAG = /:(?:[^:/]+-)?cloud$/i;

/**
 * Where an Ollama said that each of its models runs (entryOf). A cloud model can have any name (`ollama cp`), so the tag
 * isn't enough.
 */
const ollamaRuns = new Map<string, 'itself' | 'cloud'>();

/** Ollama's full name of a model: `qwen3` is `qwen3:latest`. */
const tagged = (model: string) => (model.includes(':') ? model : `${model}:latest`).toLowerCase();

/** A model by the server that has it, since two on this machine can give one name to different models. */
const entryOf = (server: string, name: string) => `${server} ${tagged(name)}`;

/** Stands for Ollama's address (`host` in config.toml), for those who ask about a plain name and don't know it. */
const OLLAMA = 'ollama';

/**
 * Notes where a model of the Ollama at `server` runs, from what /api/show or /api/tags says of it: `remote_host` for a
 * cloud model. `ollamaHost` is the address that plain names go to.
 */
export function noteOllamaModel(ollamaHost: string, server: string, model: string, says: object): void {
  const runs = 'remote_host' in says && says.remote_host ? 'cloud' : 'itself';
  ollamaRuns.set(entryOf(server, model), runs);
  if (server === ollamaHost) ollamaRuns.set(entryOf(OLLAMA, model), runs);
}

/** The servers on this machine that said they are no Ollama, so that their models run where they do. */
const otherServers = new Set<string>();

/** Notes whether this server, one that whereToAsk gave, is an Ollama, once it has said so. */
export function noteServer(server: string, isOllama: boolean): void {
  if (isOllama) otherServers.delete(server);
  else otherServers.add(server);
}

/** The address a provider's server has by itself: without the `/v1` of its OpenAI-style one. */
const serverAt = (baseUrl: string) => baseUrl.replace(/\/+$/, '').replace(/\/v1$/, '');

/** The server that has `model`, as noteOllamaModel and noteServer know it: its provider's, or Ollama. */
function serverWith(model: string, ollamaHost = OLLAMA): string {
  const remote = remoteModel(model);
  return remote ? serverAt(remote.baseUrl) : ollamaHost;
}

/**
 * The name Ollama may know `model` by: its own name, or its id at a provider on this machine, which can be Ollama's
 * OpenAI-style address (`http://127.0.0.1:11434/v1`). Undefined for llama.cpp's server and a provider elsewhere.
 */
function ollamaName(model: string): string | undefined {
  const remote = remoteModel(model);
  if (!remote) return model;
  return remote.kind !== 'llama-server' && isLocalHost(remote.baseUrl) ? remote.id : undefined;
}

/** Where `model` runs, as the Ollama that has it said. Undefined until it has, and for one that no Ollama has. */
function saidToRun(model: string, ollamaHost?: string): 'itself' | 'cloud' | undefined {
  const name = ollamaName(model);
  return name === undefined ? undefined : ollamaRuns.get(entryOf(serverWith(model, ollamaHost), name));
}

/**
 * Whether `model` is one the local Ollama passes on to Ollama's cloud, as far as its tag or Ollama has said. A provider
 * may be another name for that same Ollama, so until its own server has said, what Ollama says of the name counts.
 */
export function isOllamaCloud(model: string): boolean {
  const name = ollamaName(model);
  if (name === undefined) return false;
  const maybeSame = otherServers.has(serverWith(model)) ? undefined : ollamaRuns.get(entryOf(OLLAMA, name));
  return CLOUD_TAG.test(name) || (saidToRun(model) ?? maybeSame) === 'cloud';
}

/** Whether Ollama loads `model` into its own memory: not one at a provider, nor one that runs in Ollama's cloud. */
export const ollamaLoads = (model: string) => !isRemote(model) && !isOllamaCloud(model);

/** Whether `model` runs on a hosted provider (see hostedModel) or in Ollama's cloud. */
export const isHosted = (model: string) => hostedModel(model) !== undefined || isOllamaCloud(model);

/**
 * The Ollama to ask where `model` runs, when that one hasn't said yet. A provider on this machine can be its OpenAI-style
 * address, so that one is asked too: any other server there answers that it doesn't know the question (noteServer).
 */
export function whereToAsk(ollamaHost: string, model: string): string | undefined {
  const name = ollamaName(model);
  if (name === undefined || CLOUD_TAG.test(name) || saidToRun(model, ollamaHost)) return undefined;
  return serverWith(model, ollamaHost);
}

/** Every server that may be an Ollama: the one at `ollamaHost`, and the providers on this machine that whereToAsk asks. */
export function placesToAsk(ollamaHost: string): string[] {
  const local = Object.values(providers).filter((p) => p?.kind !== 'llama-server' && isLocalHost(p?.baseUrl ?? ''));
  return [...new Set([ollamaHost, ...local.map((p) => serverAt(p.baseUrl))])];
}

/**
 * Whether `model` may have what the owner keeps on this machine. A provider's local address (runsHere) doesn't do for
 * that: behind it can be an Ollama that passes the model on to its cloud. So the server there has to have said where this
 * one runs, or that it is no Ollama. Until then the model counts as elsewhere.
 */
export function surelyHere(ollamaHost: string, model: string): boolean {
  const unsaid = whereToAsk(ollamaHost, model);
  return runsHere(ollamaHost, model) && (unsaid === undefined || otherServers.has(unsaid));
}

/**
 * Whether `model` is known to run on this machine: its server's address is here, and an Ollama model isn't one of its
 * cloud's. Until Ollama has said so (noteOllamaModel) it counts as elsewhere.
 */
export function runsHere(ollamaHost: string, model: string): boolean {
  const remote = remoteModel(model);
  if (isOllamaCloud(model)) return false;
  if (remote) return isLocalHost(remote.baseUrl);
  return isLocalHost(ollamaHost) && saidToRun(model, ollamaHost) === 'itself';
}

/**
 * The address (scheme, host and port) of the server that reads a request to `model`: its provider's, Ollama's cloud,
 * or `ollamaHost`. By address and not by name, since a provider's name can be given another `baseUrl`. Undefined when
 * it can't be read, or when Ollama hasn't said yet whether the model is its cloud's.
 */
export function serverOf(ollamaHost: string, model: string): string | undefined {
  if (isOllamaCloud(model)) return 'https://ollama.com';
  const remote = remoteModel(model);
  if (!remote && !saidToRun(model, ollamaHost)) return undefined;
  try {
    const { origin } = new URL(remote?.baseUrl ?? ollamaHost);
    return origin === 'null' ? undefined : origin;
  } catch {
    return undefined;
  }
}

/** Where `model` runs, in the words of a notice: "in Ollama's cloud", or at its provider or Ollama's address. */
export function placeOf(ollamaHost: string, model: string): string {
  if (isOllamaCloud(model)) return "in Ollama's cloud";
  return `at ${remoteModel(model)?.provider ?? ollamaHost}`;
}

/** Who gets what is sent to `model`, when that is known not to be this machine: its provider, or Ollama's cloud. */
export function providerAway(ollamaHost: string, model: string): string | undefined {
  if (isOllamaCloud(model)) return "Ollama's cloud";
  return runsHere(ollamaHost, model) ? undefined : remoteModel(model)?.provider;
}

/** Every configured provider, whether its key is set, and its picker models (prefixed). */
export function listProviders(): { name: string; ready: boolean; keyHint: string; models: string[] }[] {
  return Object.entries(providers)
    .filter(([, p]) => p?.baseUrl)
    .map(([name, p]) => {
      const r = remoteModel(`${name}/x`)!;
      return {
        name,
        ready: !missingKey(r),
        keyHint: r.keyHint,
        models: (p.models ?? []).map((m) => `${name}/${m}`),
      };
    });
}
