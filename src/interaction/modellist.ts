import type { Config } from '../config';
import { managedLocal } from '../llamastart';
import { listModels, type ModelInfo, modelCapabilities } from '../llm/client';
import { listProviders, remoteModel } from '../llm/providers';
import { type LocalModel, listLocalModels } from '../localmodels';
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
}

export interface ModelListOptions {
  /** The session's model: kept in the list when its provider's configured models leave it out. */
  current?: string;
  /** Replaces fetch for the hosted catalogues (the tests). */
  fetchImpl?: typeof fetch;
}

/**
 * Every model this engine can run, with its lab, where it runs and what it costs. It lists what it finds: an engine
 * with no models folder and no Ollama (the cloud one) answers with hosted models only, the Mac with both. Never
 * throws: a part that fails is left out and named in `warnings`.
 */
export async function listModelChoices(config: Config, o: ModelListOptions = {}): Promise<ModelList> {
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
      ...(o.current?.startsWith(`${p.name}/`) && !p.models.includes(o.current) ? [o.current] : []),
    ]);
  const catalogues: ModelChoice[] = [];
  for (const [provider, label, load] of [
    ['openrouter', 'OpenRouter', openRouterChoices],
    ['nvidia', 'NVIDIA', nvidiaChoices],
  ] as const) {
    if (!providers.some((p) => p.name === provider)) continue;
    try {
      catalogues.push(...(await load(o.fetchImpl)));
    } catch (e) {
      warnings.push(`${(e as Error).message} — showing the configured ${label} models only`);
    }
  }
  // A configured model that a catalogue lists comes from the catalogue, with its price and details.
  const listed = new Set(catalogues.map((m) => m.id));
  return {
    models: [
      ...local.map(folderChoice),
      ...ollama,
      ...configured.filter((id) => !listed.has(id)).map(configuredChoice),
      ...catalogues,
    ],
    local,
    warnings,
  };
}

const joined = (parts: (string | false | undefined)[]) => parts.filter(Boolean).join(' · ') || undefined;
const withDetail = (m: ModelChoice, detail: string | undefined): ModelChoice => (detail ? { ...m, detail } : m);
const ctx = (tokens: number) => tokens >= 1000 && `${Math.round(tokens / 1000)}k ctx`;

function folderChoice(m: LocalModel): ModelChoice {
  return withDetail(localChoice(m), joined([m.status === 'loaded' && 'loaded', m.vision && 'vision']));
}

/** Ollama's installed chat models (embedders are left out): on this machine, so local and free. */
async function ollamaChoices(host: string): Promise<ModelChoice[]> {
  const all = await listModels(host);
  const caps = await Promise.all(all.map((m) => modelCapabilities(host, m.name)));
  return all
    .map((m, i) => ({ m, caps: caps[i] }))
    .filter(({ caps }) => !caps.length || caps.includes('completion'))
    .map(({ m, caps }) => ollamaChoice(m, caps));
}

function ollamaChoice(m: ModelInfo, caps: string[]): ModelChoice {
  const detail = joined([
    m.params,
    `${(m.size / 1e9).toFixed(1)} GB`,
    caps.includes('vision') && 'vision',
    !caps.includes('tools') && 'no tools',
  ]);
  return { id: m.name, label: m.name, lab: labOf(m.name), location: 'local', cost: 'free', detail };
}

/** A `[providers.x] models` entry: free on a server on this machine, otherwise hosted at a price quail isn't told. */
function configuredChoice(id: string): ModelChoice {
  const onThisMachine = isLocalHost(remoteModel(id)?.baseUrl ?? '');
  return {
    id,
    label: id,
    lab: labOf(id),
    location: onThisMachine ? 'local' : 'remote',
    cost: onThisMachine ? 'free' : 'unknown',
  };
}

async function openRouterChoices(fetchImpl?: typeof fetch): Promise<ModelChoice[]> {
  const { openRouterModels, sortForPicker } = await import('../llm/openrouter');
  return sortForPicker(await openRouterModels({ fetchImpl })).map((m) => {
    const id = `openrouter/${m.id}`;
    const detail = joined([ctx(m.contextLength), m.vision && 'vision', !m.tools && 'chat only (no tools)']);
    const cost = costOf(m.promptPrice, m.completionPrice);
    return withDetail({ id, label: id, lab: labOf(id), location: 'remote', cost }, detail);
  });
}

/** NVIDIA NIM's catalogue: a free development quota, so every model is free. */
async function nvidiaChoices(fetchImpl?: typeof fetch): Promise<ModelChoice[]> {
  const { nvidiaModels, sortForPicker } = await import('../llm/nvidia');
  return sortForPicker(await nvidiaModels({ fetchImpl })).map((m) => {
    const id = `nvidia/${m.id}`;
    const tools = m.tools === true ? 'tools' : m.tools === false && 'chat only (no tools)';
    const detail = joined([ctx(m.contextLength), 'free quota', m.vision && 'vision', tools]);
    return withDetail({ id, label: id, lab: labOf(id), location: 'remote', cost: 'free' }, detail);
  });
}
