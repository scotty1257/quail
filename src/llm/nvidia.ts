import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { dataDir } from '../paths';
import { writePrivateFile } from '../privatefs';

/** NVIDIA NIM's hosted API (build.nvidia.com). The catalog is public; it's cached for a day. */
const NVIDIA_API = 'https://integrate.api.nvidia.com/v1';

/** How old the cached catalog may be unless a caller asks for a fresher one. */
const ONE_DAY_MS = 86_400_000;

export interface NvidiaModel {
  id: string;
  /** 0 when NVIDIA doesn't say. */
  contextLength: number;
  /** NVIDIA sends `supports_tools` for only some models; undefined means unknown (most do call tools). */
  tools: boolean | undefined;
  vision: boolean;
}

const cachePath = () => join(dataDir(), 'nvidia-models.json');

type RawModel = { id?: string; context_window?: number; model_type?: string; supports_tools?: boolean };

/**
 * Ids of catalog entries that aren't chat models: embedders, rerankers, retrievers, safety classifiers, detectors,
 * CLIP and PII taggers. They're listed in /models next to the chat models but fail on /chat/completions.
 */
const NOT_CHAT = /embed|rerank|retriever|safety|guard|detector|clip|gliner|reward|parse/i;

/** The catalog's raw JSON → the chat models, with what quail needs to know about them. */
export function parseCatalog(json: unknown): NvidiaModel[] {
  const data = (json as { data?: unknown[] })?.data;
  if (!Array.isArray(data)) return [];
  return (data as RawModel[])
    .filter((m): m is RawModel & { id: string } => typeof m?.id === 'string' && !NOT_CHAT.test(m.id))
    .map((m) => ({
      id: m.id,
      contextLength: m.context_window ?? 0,
      tools: typeof m.supports_tools === 'boolean' ? m.supports_tools : undefined,
      vision: m.model_type === 'vlm',
    }));
}

/**
 * Every NVIDIA chat model, from the cache when it's younger than `maxAgeMs` (a day unless given); `refresh` always
 * fetches. A stale cache beats nothing offline, so a failed fetch falls back to it.
 */
export async function nvidiaModels(
  o: { refresh?: boolean; maxAgeMs?: number; fetchImpl?: typeof fetch } = {},
): Promise<NvidiaModel[]> {
  const path = cachePath();
  let cached: NvidiaModel[] | undefined;
  try {
    cached = JSON.parse(readFileSync(path, 'utf8')) as NvidiaModel[];
    // A cache written before the catalog was parsed this way has no `contextLength`; refetch it.
    if (!cached.every((m) => typeof m?.contextLength === 'number')) cached = undefined;
    else if (!o.refresh && Date.now() - statSync(path).mtimeMs < (o.maxAgeMs ?? ONE_DAY_MS) && cached.length)
      return cached;
  } catch {}
  try {
    const res = await (o.fetchImpl ?? fetch)(`${NVIDIA_API}/models`, { signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const models = parseCatalog(await res.json());
    if (models.length) writePrivateFile(path, JSON.stringify(models));
    return models;
  } catch (e) {
    if (cached?.length) return cached;
    throw new Error(`Couldn't load NVIDIA's model list: ${(e as Error).message}`);
  }
}

/** The model the key check names; any chat model works, as none of them runs. */
const KEY_CHECK_MODEL = 'nvidia/nemotron-3.5-bolt-e4b';

/**
 * Is this key accepted? NVIDIA has no key endpoint and /models answers 200 to any key, so this sends a chat request
 * with no messages: authorization is checked first (403 for a bad key), then validation rejects the empty list (400)
 * before any model runs, so the check uses none of the quota. NVIDIA routes by model before it authorizes (an unknown
 * model is 404 for any key), so if the usual model has been retired the check retries once with one from the catalog.
 */
export async function checkNvidiaKey(
  key: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const probe = (model: string) =>
    fetchImpl(`${NVIDIA_API}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, messages: [] }),
      signal: AbortSignal.timeout(15_000),
    });
  try {
    let res = await probe(KEY_CHECK_MODEL);
    if (res.status === 404) {
      const other = (await nvidiaModels({ refresh: true, fetchImpl }).catch(() => []))[0]?.id;
      if (other) res = await probe(other);
    }
    if (res.status === 401 || res.status === 403) return { ok: false, error: 'NVIDIA rejected this key' };
    // 429: over the rate limit, which NVIDIA only counts for a key it knows.
    if (res.ok || res.status === 400 || res.status === 422 || res.status === 429) return { ok: true };
    return { ok: false, error: `NVIDIA answered HTTP ${res.status}` };
  } catch (e) {
    return { ok: false, error: `couldn't reach NVIDIA: ${(e as Error).message}` };
  }
}

/** "128k ctx · free quota · vision · tools" for pickers and lists. Says "chat only" only when NVIDIA says so. */
export function modelHint(m: NvidiaModel): string {
  const ctx = m.contextLength >= 1000 ? `${Math.round(m.contextLength / 1000)}k ctx` : '';
  const tools = m.tools === true ? 'tools' : m.tools === false ? 'chat only (no tools)' : '';
  return [ctx, 'free quota', m.vision ? 'vision' : '', tools].filter(Boolean).join(' · ');
}

/** Known tool callers first, then unknown, then chat-only; by id within each. */
export function sortForPicker(models: NvidiaModel[]): NvidiaModel[] {
  const rank = (m: NvidiaModel) => (m.tools === true ? 0 : m.tools === undefined ? 1 : 2);
  return [...models].sort((a, b) => rank(a) - rank(b) || a.id.localeCompare(b.id));
}
