import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DATA_DIR } from '../config';

/** OpenRouter's model catalog and key check. The catalog is public; it's cached for a day. */
export const OPENROUTER_API = 'https://openrouter.ai/api/v1';

export interface OpenRouterModel {
  id: string;
  name: string;
  contextLength: number;
  /** US$ per million tokens. */
  promptPrice: number;
  completionPrice: number;
  tools: boolean;
  vision: boolean;
}

const cachePath = () => join(process.env.QUAIL_DATA_DIR || DATA_DIR, 'openrouter-models.json');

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
    }));
}

/** Every OpenRouter model (from the cache when it's less than a day old; a stale cache beats nothing offline). */
export async function openRouterModels(
  o: { refresh?: boolean; fetchImpl?: typeof fetch } = {},
): Promise<OpenRouterModel[]> {
  const path = cachePath();
  let cached: OpenRouterModel[] | undefined;
  try {
    cached = JSON.parse(readFileSync(path, 'utf8')) as OpenRouterModel[];
    if (!o.refresh && Date.now() - statSync(path).mtimeMs < 86_400_000 && cached.length) return cached;
  } catch {}
  try {
    const res = await (o.fetchImpl ?? fetch)(`${OPENROUTER_API}/models`, { signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const models = parseCatalog(await res.json());
    if (models.length) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, JSON.stringify(models));
    }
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
    return { ok: true, label: d.label, remaining: d.limit_remaining };
  } catch (e) {
    return { ok: false, error: `couldn't reach OpenRouter: ${(e as Error).message}` };
  }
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
