import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { dataDir } from '../paths';
import { writePrivateFile } from '../privatefs';
import { displayText } from '../util/text';
import {
  type HfFile,
  type HfModelDetails,
  type HfOptions,
  type HfQuant,
  isPlainFileName,
  isSafeRepoPath,
  modelDetails,
} from './hf';

/**
 * A day's cache of Hugging Face repo details for /model, so opening the same model's details again (an installed
 * model's page, or going back and forth in Find) doesn't wait on the Hub. A repo's quants and card rarely change
 * within a day; a new upload shows up by tomorrow. One small JSON file in the data folder, 0600 like quail's other
 * files, holding at most MAX_ENTRIES repos.
 */

/**
 * The file's format: a file of any other version is ignored and rewritten. 2: n-gram tables stopped being quants,
 * and a build borrows one as a file with `saveAs`.
 */
export const HF_CACHE_VERSION = 2;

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
    writePrivateFile(hfCachePath(), JSON.stringify({ version: HF_CACHE_VERSION, entries: trim(entries, now) }));
  } catch {
    // A cache that can't be written costs a refetch next time, nothing more.
  }
  return details;
}

/**
 * The cache's entries, or none when the file is missing, damaged or another version. The file sits in the user's data
 * folder, but what it holds came from the Hub, so each entry is rebuilt field by field (strings cleaned of terminal
 * escapes again) and one that doesn't hold together is dropped, to be fetched afresh.
 */
function readCache(): Record<string, Entry> {
  try {
    const v = JSON.parse(readFileSync(hfCachePath(), 'utf8')) as { version?: unknown; entries?: unknown };
    if (v?.version !== HF_CACHE_VERSION || !isObject(v.entries)) return {};
    const out: Record<string, Entry> = {};
    for (const [key, e] of Object.entries(v.entries)) {
      if (!isObject(e) || !finite(e.at)) continue;
      const details = toDetails(e.details, key);
      if (details) out[key] = { at: e.at, details };
    }
    return out;
  } catch {
    return {};
  }
}

/** Thrown inside toDetails when a field is the wrong shape. */
class Bad extends Error {}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

function str(v: unknown): string {
  if (typeof v !== 'string') throw new Bad();
  return displayText(v);
}
function optStr(v: unknown): string | undefined {
  return v === undefined ? undefined : str(v);
}
function num(v: unknown): number {
  if (!finite(v)) throw new Bad();
  return v;
}
function optNum(v: unknown): number | undefined {
  return v === undefined ? undefined : num(v);
}
function arr(v: unknown): unknown[] {
  if (!Array.isArray(v)) throw new Bad();
  return v;
}

function toFile(v: unknown): HfFile {
  if (!isObject(v) || !isSafeRepoPath(v.path)) throw new Bad();
  const size = optNum(v.size);
  const sha256 = optStr(v.sha256);
  if (v.saveAs !== undefined && !isPlainFileName(v.saveAs)) throw new Bad();
  return {
    path: v.path,
    ...(size !== undefined ? { size } : {}),
    ...(sha256 !== undefined ? { sha256 } : {}),
    ...(v.saveAs !== undefined ? { saveAs: v.saveAs } : {}),
  };
}

function toQuant(v: unknown): HfQuant {
  if (!isObject(v) || typeof v.complete !== 'boolean') throw new Bad();
  const size = optNum(v.size);
  return {
    name: str(v.name),
    files: arr(v.files).map(toFile),
    ...(size !== undefined ? { size } : {}),
    complete: v.complete,
  };
}

/** A cached entry rebuilt as HfModelDetails, or undefined when any field is the wrong shape or it is for another repo. */
function toDetails(v: unknown, key: string): HfModelDetails | undefined {
  try {
    if (!isObject(v) || typeof v.gated !== 'boolean') return undefined;
    const id = str(v.id);
    if (id.toLowerCase() !== key) return undefined;
    const optional = {
      lastModified: optStr(v.lastModified),
      createdAt: optStr(v.createdAt),
      pipelineTag: optStr(v.pipelineTag),
      license: optStr(v.license),
      baseModel: optStr(v.baseModel),
      parameters: optNum(v.parameters),
      contextLength: optNum(v.contextLength),
      architecture: optStr(v.architecture),
    };
    return {
      id,
      author: str(v.author),
      downloads: num(v.downloads),
      likes: num(v.likes),
      gated: v.gated,
      summary: str(v.summary),
      quants: arr(v.quants).map(toQuant),
      projectors: arr(v.projectors).map(toFile),
      ...Object.fromEntries(Object.entries(optional).filter(([, x]) => x !== undefined)),
    };
  } catch (e) {
    if (e instanceof Bad) return undefined;
    throw e;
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
