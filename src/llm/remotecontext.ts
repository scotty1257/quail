import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { dataDir } from '../paths';
import { writePrivateFile } from '../privatefs';
import { isLocalHost } from '../util/http';
import { nvidiaModels } from './nvidia';
import { openRouterModels } from './openrouter';
import { type RemoteModel, remoteModel } from './providers';

/**
 * The context window a hosted provider reports for a model, so a remote model's budget, context meter and compaction
 * trigger use its real window and not the 131072 default. numCtx reads it synchronously several times per step, so
 * learned values sit in memory and in a small file under the data directory that the next process reads at once.
 * An explicit `[context]` entry for the model still wins (config numCtx).
 */

const fileIn = (dir: string) => join(dir, 'remote-context.json');

/** How long after asking a provider (still waiting, offline, model not listed) the next turn may ask it again. */
const RETRY_AFTER_MS = 10 * 60_000;

/**
 * The learned windows, keyed by the provider's base URL and the model id (so renaming a provider or pointing it
 * elsewhere doesn't carry a stale window over), with when each unknown one was last asked, for the data directory
 * they were read from: a test with another temp HOME, or `quail eval` switching directories, never sees another
 * directory's values.
 */
let memo: { dir: string; windows: Record<string, number>; asked: Map<string, number> } | undefined;

function state() {
  const dir = dataDir();
  if (memo?.dir === dir) return memo;
  memo = { dir, windows: readWindows(dir), asked: new Map() };
  return memo;
}

function readWindows(dir: string): Record<string, number> {
  try {
    const raw = JSON.parse(readFileSync(fileIn(dir), 'utf8')) as Record<string, unknown>;
    return Object.fromEntries(Object.entries(raw).filter(([, n]) => isWindow(n))) as Record<string, number>;
  } catch {
    return {};
  }
}

const isWindow = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n > 0;

const keyOf = (r: RemoteModel) => `${r.baseUrl} ${r.id}`;

/** The provider behind `model` when it is hosted elsewhere; undefined for Ollama, llama-server and this machine. */
function hostedModel(model: string): RemoteModel | undefined {
  const r = remoteModel(model);
  if (!r || r.kind === 'llama-server' || isLocalHost(r.baseUrl)) return undefined;
  return r;
}

/** The window the provider reported for this hosted model, if one has been learned. Cheap: no I/O after the first. */
export function remoteContextLength(model: string): number | undefined {
  const r = hostedModel(model);
  return r ? state().windows[keyOf(r)] : undefined;
}

/**
 * Whether `learnRemoteContext` is worth calling for `model`: it is hosted, its window isn't known yet, and the
 * provider wasn't asked in vain a short while ago (so an offline provider doesn't slow every turn).
 */
export function wantsRemoteContext(model: string): boolean {
  const r = hostedModel(model);
  if (!r) return false;
  const s = state();
  if (s.windows[keyOf(r)] !== undefined) return false;
  const last = s.asked.get(keyOf(r));
  return last === undefined || Date.now() - last > RETRY_AFTER_MS;
}

/** The fields OpenAI-compatible servers put a model's window in (vLLM: max_model_len; others vary). */
const WINDOW_FIELDS = ['context_length', 'context_window', 'max_model_len', 'max_context_length'];

/** The window a `/models` listing gives for model `id`: its first positive integer window field. */
export function windowFromListing(json: unknown, id: string): number | undefined {
  const data = (json as { data?: unknown })?.data;
  if (!Array.isArray(data)) return undefined;
  const entry = data.find((m) => (m as { id?: unknown })?.id === id) as Record<string, unknown> | undefined;
  if (!entry) return undefined;
  return WINDOW_FIELDS.map((f) => entry[f]).find(isWindow);
}

const hostOf = (baseUrl: string) => {
  try {
    return new URL(baseUrl).hostname;
  } catch {
    return '';
  }
};

/** Ask the provider: OpenRouter's and NVIDIA's cached catalogs, else the provider's own `/models`. */
async function askProvider(r: RemoteModel, fetchImpl: typeof fetch): Promise<number | undefined> {
  const host = hostOf(r.baseUrl);
  if (host === 'openrouter.ai')
    return (await openRouterModels({ fetchImpl })).find((m) => m.id === r.id)?.contextLength;
  if (host === 'integrate.api.nvidia.com')
    return (await nvidiaModels({ fetchImpl })).find((m) => m.id === r.id)?.contextLength;
  const res = await fetchImpl(`${r.baseUrl}/models`, {
    headers: { ...(r.apiKey ? { Authorization: `Bearer ${r.apiKey}` } : {}), ...r.headers },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) return undefined;
  return windowFromListing(await res.json(), r.id);
}

/**
 * Learn `model`'s window from its provider and keep it (in memory and on disk). Returns the window, or undefined
 * when the model is local or the provider couldn't say: offline, an HTTP error, a model it doesn't list. Never throws.
 */
export async function learnRemoteContext(
  model: string,
  o: { fetchImpl?: typeof fetch } = {},
): Promise<number | undefined> {
  const r = hostedModel(model);
  if (!r) return undefined;
  const s = state();
  const key = keyOf(r);
  // Noted before asking, so a turn that starts while a slow provider is still answering doesn't ask again.
  s.asked.set(key, Date.now());
  try {
    const n = await askProvider(r, o.fetchImpl ?? fetch);
    if (!isWindow(n)) return undefined;
    s.windows[key] = n;
    s.asked.delete(key);
  } catch {
    return undefined;
  }
  try {
    writePrivateFile(fileIn(s.dir), JSON.stringify(s.windows));
  } catch {} // Not kept for the next process; this one still knows it.
  return s.windows[key];
}
