import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { dataDir } from '../paths';
import { writePrivateFile } from '../privatefs';
import { type RequestCost, readUsd } from '../util/cost';
import { isElsewhere, type RemoteModel } from './providers';

/** OpenRouter's model catalog and key check. The catalog is public; it's cached for a day. */
const OPENROUTER_API = 'https://openrouter.ai/api/v1';

/** How old the cached catalog may be unless a caller asks for a fresher one. */
const ONE_DAY_MS = 86_400_000;

export interface OpenRouterModel {
  id: string;
  name: string;
  contextLength: number;
  /** US$ per million tokens. */
  promptPrice: number;
  completionPrice: number;
  tools: boolean;
  vision: boolean;
  /** Lists `reasoning` among its supported parameters: it can think, and quail can ask how much. */
  reasoning: boolean;
}

/** What a reply's usage says of its cost, as OpenRouter names it. Another server can send anything here. */
export interface ReportedCost {
  cost?: unknown;
  is_byok?: unknown;
  cost_details?: { upstream_inference_cost?: unknown } | null;
}

/**
 * What a request to `r` cost, from the usage of its reply. OpenRouter puts `cost` in every usage without being asked,
 * in its credits, which are US$ (openrouter.ai/docs/use-cases/usage-accounting). For a request on the owner's own
 * provider key (`is_byok`) that is only OpenRouter's fee: the provider bills `upstream_inference_cost` itself, so both
 * count, and the fee alone is no cost. Another provider's `cost` may be in any unit, so it isn't read.
 */
export function requestCost(r: RemoteModel, usage: ReportedCost): RequestCost {
  const fee = r.provider === 'openrouter' ? readUsd(usage.cost) : undefined;
  const upstream = usage.is_byok === true ? readUsd(usage.cost_details?.upstream_inference_cost) : 0;
  if (fee !== undefined && upstream !== undefined) return { costUsd: fee + upstream };
  return isElsewhere(r) ? { costUnknown: true } : {};
}

const cachePath = () => join(dataDir(), 'openrouter-models.json');

type RawModel = {
  id?: string;
  name?: string;
  context_length?: number;
  pricing?: { prompt?: string; completion?: string };
  supported_parameters?: string[];
  architecture?: { input_modalities?: string[] };
};

/** The catalog's raw JSON → what quail needs. */
export function parseCatalog(json: unknown): OpenRouterModel[] {
  const data = (json as { data?: unknown[] })?.data;
  if (!Array.isArray(data)) return [];
  return (data as RawModel[])
    .filter((m) => typeof m?.id === 'string')
    .map((m) => ({
      id: m.id!,
      name: m.name ?? m.id!,
      contextLength: m.context_length ?? 0,
      promptPrice: Number(m.pricing?.prompt ?? 0) * 1e6,
      completionPrice: Number(m.pricing?.completion ?? 0) * 1e6,
      tools: (m.supported_parameters ?? []).includes('tools'),
      vision: (m.architecture?.input_modalities ?? []).includes('image'),
      reasoning: (m.supported_parameters ?? []).includes('reasoning'),
    }));
}

/**
 * One model from the cached catalogue, read synchronously and never fetched: the engine asks for every status frame.
 * Undefined when there is no cache, it can't be read, or the model isn't in it. A cache written before `reasoning`
 * existed lacks the field, which reads as "unknown", not "can't think".
 */
export function cachedOpenRouterModel(id: string): OpenRouterModel | undefined {
  try {
    const models = JSON.parse(readFileSync(cachePath(), 'utf8')) as OpenRouterModel[];
    return models.find((m) => m.id === id);
  } catch {
    return undefined;
  }
}

/**
 * Whether OpenRouter's list, as far as quail has read it, says that this model takes pictures. False for a model that is
 * asked anywhere else, whatever its provider is called: the list says nothing of it.
 */
export function listedAsSeeing(r: RemoteModel | undefined): boolean {
  if (!r || !URL.canParse(r.baseUrl) || new URL(r.baseUrl).origin !== new URL(OPENROUTER_API).origin) return false;
  return cachedOpenRouterModel(r.id)?.vision === true;
}

/**
 * Every OpenRouter model, from the cache when it's younger than `maxAgeMs` (a day unless given); `refresh` always
 * fetches. A stale cache beats nothing offline, so a failed fetch falls back to it.
 */
export async function openRouterModels(
  o: { refresh?: boolean; maxAgeMs?: number; fetchImpl?: typeof fetch } = {},
): Promise<OpenRouterModel[]> {
  const path = cachePath();
  let cached: OpenRouterModel[] | undefined;
  try {
    cached = JSON.parse(readFileSync(path, 'utf8')) as OpenRouterModel[];
    if (!o.refresh && Date.now() - statSync(path).mtimeMs < (o.maxAgeMs ?? ONE_DAY_MS) && cached.length) return cached;
  } catch {}
  try {
    const res = await (o.fetchImpl ?? fetch)(`${OPENROUTER_API}/models`, { signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const models = parseCatalog(await res.json());
    if (models.length) writePrivateFile(path, JSON.stringify(models));
    return models;
  } catch (e) {
    if (cached?.length) return cached;
    throw new Error(`Couldn't load OpenRouter's model list: ${(e as Error).message}`);
  }
}

/** Is this key accepted? Returns its label and remaining credit when OpenRouter says. */
export async function checkOpenRouterKey(
  key: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: true; label?: string; remaining?: number | null } | { ok: false; error: string }> {
  try {
    const res = await fetchImpl(`${OPENROUTER_API}/key`, {
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(15_000),
    });
    if (res.status === 401 || res.status === 403) return { ok: false, error: 'OpenRouter rejected this key' };
    if (!res.ok) return { ok: false, error: `OpenRouter answered HTTP ${res.status}` };
    const d = ((await res.json()) as { data?: { label?: string; limit_remaining?: number | null } }).data ?? {};
    const balance = await accountBalance(key, fetchImpl);
    const cap = typeof d.limit_remaining === 'number' ? d.limit_remaining : undefined;
    const remaining = balance === undefined ? d.limit_remaining : Math.min(balance, cap ?? balance);
    return { ok: true, label: d.label, remaining };
  } catch (e) {
    return { ok: false, error: `couldn't reach OpenRouter: ${(e as Error).message}` };
  }
}

/**
 * The account's unspent credit, or undefined when OpenRouter doesn't say. The key's limit_remaining is only its
 * spending cap: a free-tier account with a $50 cap has $50 "remaining" and $0 to spend, and paid models answer 402.
 */
async function accountBalance(key: string, fetchImpl: typeof fetch): Promise<number | undefined> {
  try {
    const res = await fetchImpl(`${OPENROUTER_API}/credits`, {
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) return undefined;
    const d = ((await res.json()) as { data?: { total_credits?: unknown; total_usage?: unknown } }).data ?? {};
    if (typeof d.total_credits !== 'number' || typeof d.total_usage !== 'number') return undefined;
    return Math.max(0, d.total_credits - d.total_usage);
  } catch {
    return undefined;
  }
}

/** The credit part of a key-check line: what is left, or, at zero, what that means and where to add more. */
export function creditNote(remaining: number | null | undefined): string {
  if (typeof remaining !== 'number') return '';
  if (remaining < 0.005) return ' · no credit: only :free models run (add credit at openrouter.ai/settings/credits)';
  return ` · $${remaining.toFixed(2)} credit left`;
}

const price = (n: number) => (n === 0 ? 'free' : n < 0.1 ? `$${n.toFixed(3)}` : `$${n.toFixed(2)}`);

/** "128k ctx · $0.20/$0.60 per M · vision" for pickers and lists. */
export function modelHint(m: OpenRouterModel): string {
  const ctx = m.contextLength >= 1000 ? `${Math.round(m.contextLength / 1000)}k ctx` : '';
  const cost =
    m.promptPrice === 0 && m.completionPrice === 0
      ? 'free'
      : `${price(m.promptPrice)}/${price(m.completionPrice)} per M`;
  return [ctx, cost, m.vision ? 'vision' : '', m.tools ? '' : 'chat only (no tools)'].filter(Boolean).join(' · ');
}

/** Models that can call tools first (quail's agent needs them), then the rest; by id within each. */
export function sortForPicker(models: OpenRouterModel[]): OpenRouterModel[] {
  return [...models].sort((a, b) => Number(b.tools) - Number(a.tools) || a.id.localeCompare(b.id));
}
