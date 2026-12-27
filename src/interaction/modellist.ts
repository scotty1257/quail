import type { Config } from '../config';
import { listModels, type ModelInfo, modelCapabilities } from '../llm/client';
import { isOllamaCloud, listProviders, remoteModel } from '../llm/providers';
import { managedLocal } from '../models/llamastart';
import { type LocalModel, listLocalModels } from '../models/local';
import { runningStartedServers } from '../models/providerstart';
import { isLocalHost } from '../util/http';
import { costOf, labOf, localChoice, type ModelChoice } from './models';

/** The models a session on this engine can choose, as every surface lists them. */
export interface ModelList {
  /**
   * In list order: the models in quail's llama-server folder, Ollama's, the configured hosted ones, then the
   * OpenRouter and NVIDIA catalogues (tool callers first).
   */
  models: ModelChoice[];
  /** The folder's models as the router reports them, for a front end that shows their details (the terminal's). */
  local: LocalModel[];
  /** Sentences about a part that could not be listed (a catalogue offline, a foreign server on the local port). */
  warnings: string[];
  /** A hosted catalogue could not be read, so the list may be missing models. */
  incomplete: boolean;
}

/**
 * How old a hosted catalogue may be when a model picker opens. Opening the picker is when someone looks for a new
 * model, so its list should be at most minutes old; the open-time check (offeredModels) stays on the day-old cache so
 * it never waits on the network.
 */
export const PICKER_CATALOGUE_MAX_AGE_MS = 10 * 60_000;

/** How the list is gathered: what a caller already knows, and what the tests replace. */
export interface ModelListOptions {
  /** The session's model: kept in the list when its provider's configured models leave it out. */
  current?: string;
  /** How old a cached hosted catalogue may be before it is fetched again; a day unless given. */
  catalogueMaxAgeMs?: number;
  /** Replaces fetch for the hosted catalogues (the tests). */
  fetchImpl?: typeof fetch;
}

/**
 * Every model this engine can run, with its lab, where it runs and what it costs. It lists what it finds: an engine
 * with no models folder and no Ollama (the cloud one) answers with hosted models only, the Mac with both. Never
 * throws: a part that fails is left out and named in `warnings`, and a missing catalogue sets `incomplete`.
 */
export async function listModelChoices(config: Config, o: ModelListOptions = {}): Promise<ModelList> {
  const near = await nearChoices(config, o.current);
  const far = await catalogueChoices(near.providers, o.fetchImpl, o.catalogueMaxAgeMs);
  // A configured model that a catalogue lists comes from the catalogue, with its price and details.
  const listed = new Set(far.models.map((m) => m.id));
  const started = runningStartedServers();
  return {
    models: [
      ...near.local.map(folderChoice),
      ...near.ollama,
      ...near.configured.filter((id) => !listed.has(id)).map((id) => configuredChoice(id, started)),
      ...far.models,
    ],
    local: near.local,
    warnings: [...near.warnings, ...far.warnings],
    incomplete: far.warnings.length > 0,
  };
}

/** The ids an open's model is checked against, and whether a catalogue is missing from them. */
export interface OfferedModels {
  ids: string[];
  /** A hosted catalogue could not be read, so a model missing from `ids` may still exist. */
  incomplete?: boolean;
}

/**
 * The ids of the models this engine offers, for checking the ones in `wanted` (a model, and the name a profile
 * routes it to). When one of them is on this machine or among the configured models, the hosted catalogues are not
 * asked at all: they are the slow part, and an open should not wait on the network for a local model.
 */
export async function offeredModels(
  config: Config,
  wanted: string[],
  o: Pick<ModelListOptions, 'fetchImpl'> = {},
): Promise<OfferedModels> {
  const near = await nearChoices(config);
  const ids = [...near.local.map((m) => `local/${m.id}`), ...near.ollama.map((m) => m.id), ...near.configured];
  if (wanted.some((id) => ids.includes(id))) return { ids, incomplete: false };
  const far = await catalogueChoices(near.providers, o.fetchImpl);
  return { ids: [...ids, ...far.models.map((m) => m.id)], incomplete: far.warnings.length > 0 };
}

type ReadyProvider = ReturnType<typeof listProviders>[number];

/** What is listed without a hosted catalogue: the models folder, Ollama, and the configured models' names. */
async function nearChoices(config: Config, current?: string) {
  const warnings: string[] = [];
  const providers = listProviders().filter((p) => p.ready);
  // quail's llama-server: every model in its folder (asking the router, on this machine, which is loaded).
  const managed = !!managedLocal(config, 'local/x');
  const local = managed
    ? await listLocalModels(config).catch((e: Error) => {
        warnings.push(e.message);
        return [];
      })
    : [];
  const ollama = await ollamaChoices(config.host).catch((e: Error) => {
    // With a provider set up, a stopped Ollama is normal and says nothing.
    if (!providers.length) warnings.push(e.message);
    return [];
  });
  const configured = providers
    // The installed local models are listed from the folder.
    .filter((p) => !(managed && p.name === 'local'))
    .flatMap((p) => [
      ...p.models,
      ...(current?.startsWith(`${p.name}/`) && !p.models.includes(current) ? [current] : []),
    ]);
  return { providers, local, ollama, configured, warnings };
}

/**
 * The OpenRouter and NVIDIA catalogues of the providers that have a key, read at the same time (each is a network
 * request when its cache is older than `maxAgeMs`, a day unless given), OpenRouter's rows first. A catalogue that
 * fails is a warning.
 */
async function catalogueChoices(providers: ReadyProvider[], fetchImpl?: typeof fetch, maxAgeMs?: number) {
  const catalogues = (
    [
      ['openrouter', 'OpenRouter', openRouterChoices],
      ['nvidia', 'NVIDIA', nvidiaChoices],
    ] as const
  ).filter(([provider]) => providers.some((p) => p.name === provider));
  const read = await Promise.allSettled(catalogues.map(([, , load]) => load(fetchImpl, maxAgeMs)));
  const models: ModelChoice[] = [];
  const warnings: string[] = [];
  read.forEach((r, i) => {
    if (r.status === 'fulfilled') models.push(...r.value);
    else warnings.push(`${(r.reason as Error).message} — showing the configured ${catalogues[i][1]} models only`);
  });
  return { models, warnings };
}

const joined = (parts: (string | false | undefined)[]) => parts.filter(Boolean).join(' · ') || undefined;
const withDetail = (m: ModelChoice, detail: string | undefined): ModelChoice => (detail ? { ...m, detail } : m);
const ctx = (tokens: number) => tokens >= 1000 && `${Math.round(tokens / 1000)}k ctx`;

function folderChoice(m: LocalModel): ModelChoice {
  return withDetail(localChoice(m), joined([m.status === 'loaded' && 'loaded', m.vision && 'vision']));
}

/**
 * Ollama's installed chat models (embedders are left out): local and free, except its cloud's and those of an Ollama on
 * another computer (`host`), which run elsewhere at a price quail isn't told.
 */
async function ollamaChoices(host: string): Promise<ModelChoice[]> {
  const all = await listModels(host);
  const caps = await Promise.all(all.map((m) => modelCapabilities(host, m.name)));
  return all
    .map((m, i) => ({ m, caps: caps[i] }))
    .filter(({ caps }) => !caps.length || caps.includes('completion'))
    .map(({ m, caps }) => ollamaChoice(m, caps, isLocalHost(host)));
}

function ollamaChoice(m: ModelInfo, caps: string[], ollamaHere: boolean): ModelChoice {
  const cloud = isOllamaCloud(m.name);
  const detail = joined([
    m.params,
    !cloud && `${(m.size / 1e9).toFixed(1)} GB`,
    caps.includes('vision') && 'vision',
    !caps.includes('tools') && 'no tools',
  ]);
  const where =
    ollamaHere && !cloud
      ? ({ location: 'local', cost: 'free' } as const)
      : ({ location: 'remote', cost: 'unknown' } as const);
  return { id: m.name, label: m.name, lab: labOf(m.name), ...where, detail };
}

/**
 * A `[providers.x] models` entry: free on a server on this machine, otherwise hosted at a price quail isn't told. One
 * of the providers `started`, whose server quail started and still runs, has its model in memory, as /unload can free.
 */
function configuredChoice(id: string, started: string[]): ModelChoice {
  const onThisMachine = isLocalHost(remoteModel(id)?.baseUrl ?? '') && !isOllamaCloud(id);
  const choice: ModelChoice = {
    id,
    label: id,
    lab: labOf(id),
    location: onThisMachine ? 'local' : 'remote',
    cost: onThisMachine ? 'free' : 'unknown',
  };
  return withDetail(choice, started.some((name) => id.startsWith(`${name}/`)) ? 'loaded' : '');
}

async function openRouterChoices(fetchImpl?: typeof fetch, maxAgeMs?: number): Promise<ModelChoice[]> {
  const { openRouterModels, sortForPicker } = await import('../llm/openrouter');
  return sortForPicker(await openRouterModels({ fetchImpl, maxAgeMs })).map((m) => {
    const id = `openrouter/${m.id}`;
    const detail = joined([ctx(m.contextLength), m.vision && 'vision', !m.tools && 'chat only (no tools)']);
    const cost = costOf(m.promptPrice, m.completionPrice);
    // parseCatalog gives a model with no name its id, which is no name to show.
    const name = m.name && m.name !== m.id ? { name: m.name } : {};
    return withDetail({ id, label: id, ...name, lab: labOf(id), location: 'remote', cost }, detail);
  });
}

/** NVIDIA NIM's catalogue: a free development quota, so every model is free. */
async function nvidiaChoices(fetchImpl?: typeof fetch, maxAgeMs?: number): Promise<ModelChoice[]> {
  const { nvidiaModels, sortForPicker } = await import('../llm/nvidia');
  return sortForPicker(await nvidiaModels({ fetchImpl, maxAgeMs })).map((m) => {
    const id = `nvidia/${m.id}`;
    const tools = m.tools === true ? 'tools' : m.tools === false && 'chat only (no tools)';
    const detail = joined([ctx(m.contextLength), 'free quota', m.vision && 'vision', tools]);
    return withDetail({ id, label: id, lab: labOf(id), location: 'remote', cost: 'free' }, detail);
  });
}
