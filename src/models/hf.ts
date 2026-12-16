import { USER_AGENT } from '../util/http';
import { displayText } from '../util/text';

/**
 * Looking up GGUF models on Hugging Face: search for repos, then read one repo's files grouped by quantisation with
 * their sizes, so a picker can offer each quant of a model. Plain fetch against the
 * public Hub API; HF_TOKEN is sent only when set, for gated and private repos. Everything the Hub sends is untrusted:
 * strings are stripped of terminal escapes before they leave this module, and file paths that could escape a
 * download folder are dropped.
 */

/** Where the Hub lives; tests point this at a fake server. */
const DEFAULT_BASE_URL = 'https://huggingface.co';
/** The Hub usually answers in well under a second; ten seconds means it is down or the network is. */
const DEFAULT_TIMEOUT_MS = 10_000;
/** A card summary longer than this stops being a summary in a one-screen picker. */
const SUMMARY_MAX = 400;
/** The summary comes from the top of the card; cards with embedded tables run to hundreds of KB, so stop here. */
const README_MAX_BYTES = 512 * 1024;

/**
 * Options shared by every call. HF_TOKEN is
 * sent to `baseUrl`, so `baseUrl` is for tests only and must never come from config or anything a user can set.
 */
export interface HfOptions {
  baseUrl?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

/** One search hit. The search API gives createdAt but not lastModified, so either may be missing. */
export interface HfModel {
  id: string;
  author: string;
  downloads: number;
  likes: number;
  lastModified?: string;
  createdAt?: string;
  pipelineTag?: string;
  license?: string;
}

/**
 * A file in a repo, with the sha256 the downloader checks it against (LFS files only). `path` is always a safe
 * relative POSIX path: no leading '/', no empty, '.' or '..' segment, no backslash and no control character (files
 * the Hub lists otherwise are dropped). `size` is missing when the Hub didn't give one.
 */
export interface HfFile {
  path: string;
  size?: number;
  sha256?: string;
  /**
   * The base name the download is saved under, when it isn't the file's own: a shared n-gram table saved as the last
   * part of the build that borrows it (groupQuants). A plain file name, never a path.
   */
  saveAs?: string;
}

/**
 * One quantisation of a model: a display name unique within the repo (Q4_K_M, UD-Q4_K_XL…), its files (several when
 * split) and their total size, missing when any file's size is unknown. `complete` is false for a split model
 * missing some of its -of-N shards, which can't be loaded and shouldn't be offered for download.
 */
export interface HfQuant {
  name: string;
  files: HfFile[];
  size?: number;
  complete: boolean;
}

/** What the picker shows about one repo. `projectors` are the mmproj files a vision model also needs. */
export interface HfModelDetails extends HfModel {
  gated: boolean;
  baseModel?: string;
  parameters?: number;
  contextLength?: number;
  architecture?: string;
  summary: string;
  quants: HfQuant[];
  projectors: HfFile[];
}

/**
 * The fields quail reads from /api/models and /api/models/<repo>, typed `unknown` because the reply is untrusted and
 * card data is the repo author's YAML: a license can be a list, a base model an object. Readers check each type.
 */
interface ApiModel {
  id: string;
  author?: unknown;
  downloads?: unknown;
  likes?: unknown;
  lastModified?: unknown;
  createdAt?: unknown;
  pipeline_tag?: unknown;
  tags?: unknown;
  gated?: unknown;
  cardData?: { license?: unknown; base_model?: unknown };
  gguf?: { total?: unknown; architecture?: unknown; context_length?: unknown };
  siblings?: unknown;
}

/** Search the Hub for GGUF repos matching `query`, most downloaded first. */
export async function searchModels(query: string, opts: HfOptions & { limit?: number } = {}): Promise<HfModel[]> {
  const params = new URLSearchParams({
    search: query,
    filter: 'gguf',
    sort: 'downloads',
    direction: '-1',
    limit: String(opts.limit ?? 20),
  });
  const body = await hfJson(`/api/models?${params}`, opts);
  if (!Array.isArray(body) || !body.every(isApiModel)) throw unexpectedReply();
  return body.map(toModel);
}

/** Everything the picker needs about one repo: metadata, a short card summary, and its quants with their sizes. */
export async function modelDetails(repo: string, opts: HfOptions = {}): Promise<HfModelDetails> {
  const path = repoPath(repo);
  const [m, readme] = await Promise.all([
    hfJson(`/api/models/${path}?blobs=true`, opts, repo),
    fetchReadme(path, opts),
  ]);
  if (!isApiModel(m)) throw unexpectedReply();
  const files = siblingFiles(m.siblings);
  const card = typeof m.cardData === 'object' && m.cardData !== null ? m.cardData : {};
  const gguf = typeof m.gguf === 'object' && m.gguf !== null ? m.gguf : {};
  return {
    ...toModel(m),
    license: text(card.license) ?? licenseFromTags(m.tags),
    gated: Boolean(m.gated),
    baseModel: text(Array.isArray(card.base_model) ? card.base_model[0] : card.base_model),
    parameters: count(gguf.total),
    contextLength: count(gguf.context_length),
    architecture: text(gguf.architecture),
    summary: cardSummary(readme),
    quants: groupQuants(files),
    projectors: files.filter((f) => isGguf(f.path) && isProjector(f.path)),
  };
}

/**
 * Whether a repo file path is safe to join onto a download folder: relative, POSIX, no empty, '.' or '..' segment,
 * no backslash and no control character. Anything else is refused rather than repaired.
 */
export function isSafeRepoPath(path: unknown): path is string {
  if (typeof path !== 'string' || path === '' || path.startsWith('/') || path.includes('\\')) return false;
  if (/[\x00-\x1f\x7f-\x9f]/.test(path)) return false;
  return path.split('/').every((seg) => seg !== '' && seg !== '.' && seg !== '..');
}

/** Whether `name` is a safe repo path with no folder in it: a name to save a download under. */
export function isPlainFileName(name: unknown): name is string {
  return isSafeRepoPath(name) && !name.includes('/');
}

/**
 * The quantisation named in a GGUF file name, upper-cased: `Model-Q4_K_M.gguf` → Q4_K_M, `Model.q4_0.gguf` → Q4_0,
 * `UD-Q4_K_XL/Model-UD-Q4_K_XL-00001-of-00003.gguf` → UD-Q4_K_XL (Unsloth's dynamic quants keep their prefix, since
 * they differ from the plain ones). The last match wins, so a model name like "Q3-Coder" doesn't shadow the quant.
 */
export function parseQuantName(path: string): string | undefined {
  const stem = baseName(path)
    .replace(SHARD, '')
    .replace(/\.gguf$/i, '');
  const re = /(?:^|[-._])((?:UD-)?(?:I?Q\d(?:_[A-Z0-9]+)*|TQ\d_\d|MXFP4(?:_MOE)?|BF16|F16|F32))(?=[-._]|$)/gi;
  const matches = [...stem.matchAll(re)];
  return matches.at(-1)?.[1].toUpperCase();
}

/** Whether a file is a vision projector (mmproj), which runs beside a model rather than being one. */
export function isProjector(path: string): boolean {
  return /mmproj/i.test(baseName(path));
}

/**
 * Whether a file is a Qwen4 n-gram table (its per-layer token embedding), which a build loads as its last part
 * rather than being a model: ISTA-DASLab's GSQ-RCO repo keeps one in `ngram/` for every build to share.
 */
export function isNgramTable(path: string): boolean {
  return /(^|\/)ngram\//i.test(path) || /[-_.]ngram[-_.]/i.test(baseName(path));
}

/**
 * GGUF model files grouped into quants, smallest first. A split model (`-00001-of-00003.gguf`, often in a folder
 * named after the quant) is one quant whose size is the sum of its shards, since that is what gets loaded.
 * Projectors and non-GGUF files are left out. N-gram tables are not quants: a split build missing only its last
 * part, in a repo that has one, borrows the smallest (the card measures no difference in speed or memory between
 * them, only in download size) saved under that part's name, which is how llama.cpp finds it.
 */
export function groupQuants(files: HfFile[]): HfQuant[] {
  const tables = files
    .filter((f) => isGguf(f.path) && isNgramTable(f.path))
    .sort((a, b) => (a.size ?? Number.POSITIVE_INFINITY) - (b.size ?? Number.POSITIVE_INFINITY));
  const groups = new Map<string, { stem: string; shards?: number; files: HfFile[] }>();
  for (const f of files) {
    if (!isGguf(f.path) || isProjector(f.path) || isNgramTable(f.path)) continue;
    const shards = shardCount(f.path);
    const stem = f.path.replace(SHARD, '').replace(/\.gguf$/i, '');
    // A split model and a single file with the same stem are different downloads, so they key apart.
    const key = shards ? `${stem}\0${shards}` : stem;
    const group = groups.get(key) ?? { stem, shards, files: [] };
    group.files.push(f);
    groups.set(key, group);
  }
  const quants = [...groups.values()].map(({ stem, shards, files: found }) => {
    const table = shards && tables[0] && lacksOnlyLastShard(found, shards) ? tables[0] : undefined;
    const group = table ? [...found, { ...table, saveAs: shardName(baseName(stem), shards!, shards!) }] : found;
    const size = totalSize(group);
    return {
      stem,
      quant: {
        name: parseQuantName(`${stem}.gguf`) ?? baseName(stem),
        // By the name saved under, so a borrowed table sorts as the last part it becomes.
        files: group.sort((a, b) => (a.saveAs ?? a.path).localeCompare(b.saveAs ?? b.path)),
        size,
        complete: shards === undefined || !!table || hasEveryShard(group, shards),
      },
    };
  });
  const seen = new Map<string, number>();
  for (const { quant } of quants) seen.set(quant.name, (seen.get(quant.name) ?? 0) + 1);
  return quants
    .map(({ stem, quant }) => ((seen.get(quant.name) ?? 0) > 1 ? { ...quant, name: `${quant.name} (${stem})` } : quant))
    .sort((a, b) => (a.size ?? Number.POSITIVE_INFINITY) - (b.size ?? Number.POSITIVE_INFINITY));
}

/**
 * The first paragraph of prose in a model card, as plain text of at most 400 characters. Cards open with YAML
 * frontmatter, logos, badge rows and HTML banners, so those are skipped along with headings, tables, lists, quotes
 * and code; links keep their text. Returns '' when there is no prose.
 */
export function cardSummary(markdown: string): string {
  const lines = stripFrontmatter(markdown).split(/\r?\n/);
  const paragraph: string[] = [];
  let skipping: 'html' | 'code' | undefined;
  for (const raw of lines) {
    const line = raw.trim();
    if (skipping === 'code') {
      if (/^(```|~~~)/.test(line)) skipping = undefined;
      continue;
    }
    if (skipping === 'html') {
      // An HTML block runs to the next blank line, as in CommonMark.
      if (line === '') skipping = undefined;
      continue;
    }
    if (line === '') {
      if (paragraph.length) break;
      continue;
    }
    if (/^(```|~~~)/.test(line)) {
      if (paragraph.length) break;
      skipping = 'code';
      continue;
    }
    if (/^<[a-z!/]/i.test(line)) {
      if (paragraph.length) break;
      skipping = 'html';
      continue;
    }
    if (/^(#|\||>|[-*+] |\d+\. |---|\*\*\*|===)/.test(line)) {
      if (paragraph.length) break;
      continue;
    }
    const prose = plainText(line);
    if (prose) paragraph.push(prose);
  }
  return truncate(paragraph.join(' '), SUMMARY_MAX);
}

/** The license from a repo's `license:…` tag, for search hits, which carry no card data. */
export function licenseFromTags(tags: unknown): string | undefined {
  if (!Array.isArray(tags)) return undefined;
  const tag = tags.find((t): t is string => typeof t === 'string' && t.startsWith('license:'));
  return text(tag?.slice('license:'.length));
}

const SHARD = /-(\d{5})-of-(\d{5})\.gguf$/i;

function shardCount(path: string): number | undefined {
  const m = SHARD.exec(path);
  return m ? Number(m[2]) : undefined;
}

/** Every shard 1..N present exactly once: a split model missing one can't be loaded. */
function hasEveryShard(files: HfFile[], shards: number): boolean {
  const indices = new Set(files.map((f) => Number(SHARD.exec(f.path)?.[1])));
  if (indices.size !== files.length || files.length !== shards) return false;
  for (let i = 1; i <= shards; i++) if (!indices.has(i)) return false;
  return true;
}

/** Shards 1..N-1 present exactly once and N missing: a build whose last part is a shared n-gram table. */
function lacksOnlyLastShard(files: HfFile[], shards: number): boolean {
  if (shards < 2 || files.length !== shards - 1) return false;
  const indices = new Set(files.map((f) => Number(SHARD.exec(f.path)?.[1])));
  for (let i = 1; i < shards; i++) if (!indices.has(i)) return false;
  return true;
}

/** `M` part 2 of 2 → `M-00002-of-00002.gguf`. */
const shardName = (stem: string, part: number, of: number) =>
  `${stem}-${String(part).padStart(5, '0')}-of-${String(of).padStart(5, '0')}.gguf`;

/** The sum of the files' sizes, or undefined when any is missing or zero, since then the total is unknown. */
function totalSize(files: HfFile[]): number | undefined {
  let sum = 0;
  for (const f of files) {
    if (!f.size) return undefined;
    sum += f.size;
  }
  return sum;
}

/** The Hub's file list, keeping only well-formed entries with a safe path. */
function siblingFiles(siblings: unknown): HfFile[] {
  if (!Array.isArray(siblings)) return [];
  const files: HfFile[] = [];
  for (const s of siblings) {
    if (typeof s !== 'object' || s === null || !isSafeRepoPath(s.rfilename)) continue;
    const lfs = typeof s.lfs === 'object' && s.lfs !== null ? s.lfs : {};
    const sha256 = typeof lfs.sha256 === 'string' && /^[0-9a-f]{64}$/i.test(lfs.sha256) ? lfs.sha256 : undefined;
    files.push({ path: s.rfilename, size: count(s.size) ?? count(lfs.size), sha256 });
  }
  return files;
}

/** A string from the Hub made safe to print, or undefined when it isn't a non-empty string. */
function text(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined;
  return displayText(v).trim() || undefined;
}

/** A non-negative finite number, or undefined. */
function count(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined;
}

function isApiModel(v: unknown): v is ApiModel {
  return typeof v === 'object' && v !== null && typeof (v as { id?: unknown }).id === 'string';
}

function isGguf(path: string): boolean {
  return /\.gguf$/i.test(path);
}

function baseName(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

function toModel(m: ApiModel): HfModel {
  const id = text(m.id) ?? '';
  return {
    id,
    author: text(m.author) ?? id.split('/')[0],
    downloads: count(m.downloads) ?? 0,
    likes: count(m.likes) ?? 0,
    createdAt: text(m.createdAt),
    lastModified: text(m.lastModified),
    pipelineTag: text(m.pipeline_tag),
    license: licenseFromTags(m.tags),
  };
}

function stripFrontmatter(markdown: string): string {
  return markdown.replace(/^﻿?---\r?\n[\s\S]*?\r?\n---\r?\n/, '');
}

/** One line of Markdown as plain text: images and badges dropped, links reduced to their text, markup removed. */
function plainText(line: string): string {
  return displayText(line)
    .replace(/\[!\[[^\]]*\]\([^)]*\)\]\([^)]*\)/g, '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/<[^>]+>/g, '')
    .replace(/(\*\*|__|`)/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max - 1);
  const space = cut.lastIndexOf(' ');
  return `${(space > max / 2 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

/** `owner/name` checked and escaped for a URL path, so a typo can't reach some other endpoint. */
function repoPath(repo: string): string {
  const parts = repo.split('/');
  const valid = parts.length === 2 && parts.every((p) => /^[\w.-]+$/.test(p) && p !== '.' && p !== '..');
  if (!valid) throw new Error(`${repo} isn't a Hugging Face model name: use owner/name`);
  return parts.map(encodeURIComponent).join('/');
}

/**
 * The first 512 KB of the README, or '' when it is missing, gated or slow: the details are still worth showing
 * without it. Read as a stream and cancelled at the cap, so a huge or endless card costs nothing more.
 */
async function fetchReadme(path: string, opts: HfOptions): Promise<string> {
  try {
    const res = await hfGet(`/${path}/raw/main/README.md`, opts);
    if (!res.ok || !res.body) return '';
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    while (bytes < README_MAX_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      bytes += value.byteLength;
    }
    await reader.cancel().catch(() => {});
    return new TextDecoder().decode(Buffer.concat(chunks).subarray(0, README_MAX_BYTES));
  } catch {
    return '';
  }
}

/**
 * GET a JSON reply: status checked, body read and parsed under the same timeout and plain-English errors as the
 * request itself, so a stall mid-body or a proxy's HTML page doesn't surface as a raw exception.
 */
async function hfJson(path: string, opts: HfOptions, repo?: string): Promise<unknown> {
  const res = await hfGet(path, opts);
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw httpError(res.status, repo);
  }
  let body: string;
  try {
    body = await res.text();
  } catch (err) {
    throw networkError(err, opts);
  }
  try {
    return JSON.parse(body);
  } catch {
    throw unexpectedReply();
  }
}

function unexpectedReply(): Error {
  return new Error(
    "Hugging Face sent an unexpected reply: check your network isn't behind a login page, then try again",
  );
}

/** GET from the Hub with quail's User-Agent, HF_TOKEN when set (read now, not at import) and a timeout. */
async function hfGet(path: string, opts: HfOptions): Promise<Response> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const token = process.env.HF_TOKEN;
  const headers: Record<string, string> = { 'User-Agent': USER_AGENT };
  if (token) headers.Authorization = `Bearer ${token}`;
  const signal = opts.signal
    ? AbortSignal.any([opts.signal, AbortSignal.timeout(timeoutMs)])
    : AbortSignal.timeout(timeoutMs);
  const url = `${opts.baseUrl ?? DEFAULT_BASE_URL}${path}`;
  try {
    return await fetch(url, { headers, signal });
  } catch (err) {
    // A kept-alive connection the server already closed fails at once ("other side closed"); a GET is safe to repeat,
    // so try once more on a fresh connection before giving up. Seen on Node 22 after an interrupted download.
    if (!closedConnection(err) || signal.aborted) throw networkError(err, opts);
    try {
      return await fetch(url, { headers, signal });
    } catch (again) {
      throw networkError(again, opts);
    }
  }
}

/** Whether a fetch failed because the connection was closed under it, rather than a timeout or a refusal. */
export function closedConnection(err: unknown): boolean {
  const cause = (err as { cause?: { code?: string; message?: string } }).cause;
  return cause?.code === 'UND_ERR_SOCKET' || /other side closed|socket hang up|ECONNRESET/i.test(cause?.message ?? '');
}

/** A failed request or body read in plain English; the caller's own abort passes through unchanged. */
function networkError(err: unknown, opts: HfOptions): unknown {
  if (opts.signal?.aborted) return err;
  const e = err as Error & { cause?: Error };
  if (e.name === 'TimeoutError' || e.cause?.name === 'TimeoutError') {
    return new Error(
      `Couldn't reach Hugging Face: no answer within ${(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS) / 1000} s`,
    );
  }
  return new Error(`Couldn't reach Hugging Face: ${displayText(e.cause?.message ?? e.message ?? String(err))}`);
}

/**
 * A plain-English error for a failed Hub request. The Hub answers 401, not 404, for a repo that doesn't exist when no
 * token is sent (it won't say whether a private repo exists), so the 401 message also asks to check the name.
 */
function httpError(status: number, repo?: string): Error {
  const what = repo ?? 'the search';
  if (status === 404 && repo) return new Error(`No model ${repo} on Hugging Face`);
  if (status === 401 || status === 403) {
    if (process.env.HF_TOKEN)
      return new Error(`Hugging Face refused HF_TOKEN for ${what}: check the token can read it and the name is right`);
    return new Error(`Hugging Face says ${what} needs a token: set HF_TOKEN, or check the name is right`);
  }
  if (status === 429) return new Error('Hugging Face is limiting requests: wait a minute and try again');
  return new Error(`Hugging Face answered HTTP ${status} for ${what}: try again later`);
}
