import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { type HfModelDetails, type HfOptions, modelDetails } from './hf';
import { dataDir } from './paths';
import { writePrivateFile } from './privatefs';

/**
 * A day's cache of Hugging Face repo details for /model, so opening the same model's details again (an installed
 * model's page, or going back and forth in Find) doesn't wait on the Hub. A repo's quants and card rarely change
 * within a day; a new upload shows up by tomorrow. One small JSON file in the data folder, 0600 like quail's other
 * files, holding at most MAX_ENTRIES repos.
 */

/** How long an entry is good for. */
export const HF_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
/** Each entry is a few KB (the summary is capped, the file list is a repo's quants): twenty keeps the file small. */
const MAX_ENTRIES = 20;

/** Where the cache lives, read when called so tests can point the data folder elsewhere. */
export const hfCachePath = () => join(dataDir(), 'hf-details.json');

interface Entry {
  at: number;
  details: HfModelDetails;
}

export interface CacheOptions extends HfOptions {
  /** The clock, for tests. */
  now?: number;
  /** What fetches a repo on a miss; modelDetails by default. */
  fetch?: (repo: string, opts: HfOptions) => Promise<HfModelDetails>;
}

/** modelDetails, answered from the cache when this repo was fetched in the last 24 hours. A failure isn't cached. */
export async function cachedModelDetails(repo: string, opts: CacheOptions = {}): Promise<HfModelDetails> {
  const { now = Date.now(), fetch = modelDetails, ...hf } = opts;
  const key = repo.toLowerCase();
  const entries = readCache();
  const hit = entries[key];
  if (hit && now - hit.at >= 0 && now - hit.at < HF_CACHE_TTL_MS) return hit.details;
  const details = await fetch(repo, hf);
  entries[key] = { at: now, details };
  try {
    writePrivateFile(hfCachePath(), JSON.stringify(trim(entries, now)));
  } catch {
    // A cache that can't be written costs a refetch next time, nothing more.
  }
  return details;
}

/** The cache's entries, or none when the file is missing or damaged (it is rewritten on the next fetch). */
function readCache(): Record<string, Entry> {
  try {
    const v = JSON.parse(readFileSync(hfCachePath(), 'utf8')) as unknown;
    if (typeof v !== 'object' || v === null || Array.isArray(v)) return {};
    const out: Record<string, Entry> = {};
    for (const [k, e] of Object.entries(v as Record<string, Partial<Entry>>))
      if (typeof e?.at === 'number' && typeof e.details?.id === 'string' && Array.isArray(e.details.quants))
        out[k] = e as Entry;
    return out;
  } catch {
    return {};
  }
}

/** The entries still fresh at `now`, newest MAX_ENTRIES only. */
function trim(entries: Record<string, Entry>, now: number): Record<string, Entry> {
  const fresh = Object.entries(entries)
    .filter(([, e]) => now - e.at < HF_CACHE_TTL_MS)
    .sort(([, a], [, b]) => b.at - a.at)
    .slice(0, MAX_ENTRIES);
  return Object.fromEntries(fresh);
}
