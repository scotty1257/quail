import { type Fit, modelFit } from './memfit';
import { USER_AGENT } from './util/http';

/**
 * Looking up GGUF models on Hugging Face: search for repos, then read one repo's files grouped by quantisation with
 * a memory-fit verdict, so a picker can offer "which quant of this model will run here". Plain fetch against the
 * public Hub API; HF_TOKEN is sent only when set, for gated and private repos.
 */

/** Where the Hub lives; tests point this at a fake server. */
const DEFAULT_BASE_URL = 'https://huggingface.co';
/** The Hub usually answers in well under a second; ten seconds means it is down or the network is. */
const DEFAULT_TIMEOUT_MS = 10_000;
/** A card summary longer than this stops being a summary in a one-screen picker. */
const SUMMARY_MAX = 400;

/** Options shared by every call. `ram` overrides the machine's memory for the fit verdict (tests use it). */
export interface HfOptions {
  baseUrl?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  ram?: number;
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

/** A file in a repo, with the sha256 the downloader checks it against (LFS files only). */
export interface HfFile {
  path: string;
  size: number;
  sha256?: string;
}

/** One quantisation of a model: its name (Q4_K_M, UD-Q4_K_XL…), its files (several when split) and their total. */
export interface HfQuant {
  name: string;
  files: HfFile[];
  size: number;
  fit: Fit;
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

/** The fields quail reads from /api/models and /api/models/<repo>. */
interface ApiModel {
  id: string;
  author?: string;
  downloads?: number;
  likes?: number;
  lastModified?: string;
  createdAt?: string;
  pipeline_tag?: string;
  tags?: string[];
  gated?: boolean | string;
  cardData?: { license?: string; base_model?: string | string[] };
  gguf?: { total?: number; architecture?: string; context_length?: number };
  siblings?: { rfilename: string; size?: number; lfs?: { sha256?: string; size?: number } }[];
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
  const res = await hfGet(`/api/models?${params}`, opts);
  if (!res.ok) throw httpError(res.status);
  return ((await res.json()) as ApiModel[]).map(toModel);
}

/** Everything the picker needs about one repo: metadata, a short card summary, and its quants with a fit verdict. */
export async function modelDetails(repo: string, opts: HfOptions = {}): Promise<HfModelDetails> {
  const path = repoPath(repo);
  const [res, readme] = await Promise.all([hfGet(`/api/models/${path}?blobs=true`, opts), fetchReadme(path, opts)]);
  if (!res.ok) throw httpError(res.status, repo);
  const m = (await res.json()) as ApiModel;
  const files: HfFile[] = (m.siblings ?? []).map((s) => ({
    path: s.rfilename,
    size: s.size ?? s.lfs?.size ?? 0,
    sha256: s.lfs?.sha256,
  }));
  return {
    ...toModel(m),
    license: m.cardData?.license ?? licenseFromTags(m.tags),
    gated: Boolean(m.gated),
    baseModel: firstString(m.cardData?.base_model),
    parameters: m.gguf?.total,
    contextLength: m.gguf?.context_length,
    architecture: m.gguf?.architecture,
    summary: cardSummary(readme),
    quants: groupQuants(files, opts.ram),
    projectors: files.filter((f) => isGguf(f.path) && isProjector(f.path)),
  };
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
 * GGUF model files grouped into quants, smallest first. A split model (`-00001-of-00003.gguf`, often in a folder
 * named after the quant) is one quant whose size is the sum of its shards, since that is what has to fit in memory.
 * Projectors and non-GGUF files are left out.
 */
export function groupQuants(files: HfFile[], ram?: number): HfQuant[] {
  const groups = new Map<string, HfFile[]>();
  for (const f of files) {
    if (!isGguf(f.path) || isProjector(f.path)) continue;
    const key = f.path.replace(SHARD, '.gguf');
    groups.set(key, [...(groups.get(key) ?? []), f]);
  }
  return [...groups.entries()]
    .map(([key, group]) => {
      const size = group.reduce((sum, f) => sum + f.size, 0);
      return {
        name: parseQuantName(key) ?? baseName(key).replace(/\.gguf$/i, ''),
        files: group.sort((a, b) => a.path.localeCompare(b.path)),
        size,
        fit: modelFit(size, ram),
      };
    })
    .sort((a, b) => a.size - b.size);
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
    const text = plainText(line);
    if (text) paragraph.push(text);
  }
  return truncate(paragraph.join(' '), SUMMARY_MAX);
}

/** The license from a repo's `license:…` tag, for search hits, which carry no card data. */
export function licenseFromTags(tags: string[] | undefined): string | undefined {
  return tags?.find((t) => t.startsWith('license:'))?.slice('license:'.length);
}

const SHARD = /-\d{5}-of-\d{5}\.gguf$/i;

function isGguf(path: string): boolean {
  return /\.gguf$/i.test(path);
}

function baseName(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

function firstString(v: string | string[] | undefined): string | undefined {
  return Array.isArray(v) ? v[0] : v;
}

function toModel(m: ApiModel): HfModel {
  return {
    id: m.id,
    author: m.author ?? m.id.split('/')[0],
    downloads: m.downloads ?? 0,
    likes: m.likes ?? 0,
    createdAt: m.createdAt,
    lastModified: m.lastModified,
    pipelineTag: m.pipeline_tag,
    license: licenseFromTags(m.tags),
  };
}

function stripFrontmatter(markdown: string): string {
  return markdown.replace(/^﻿?---\r?\n[\s\S]*?\r?\n---\r?\n/, '');
}

/** One line of Markdown as plain text: images and badges dropped, links reduced to their text, markup removed. */
function plainText(line: string): string {
  return line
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

/** The README, or '' when it is missing, gated or slow: the details are still worth showing without it. */
async function fetchReadme(path: string, opts: HfOptions): Promise<string> {
  try {
    const res = await hfGet(`/${path}/raw/main/README.md`, opts);
    return res.ok ? await res.text() : '';
  } catch {
    return '';
  }
}

/** GET from the Hub with quail's User-Agent, HF_TOKEN when set (read now, not at import) and a timeout. */
async function hfGet(path: string, opts: HfOptions): Promise<Response> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const token = process.env.HF_TOKEN;
  const headers: Record<string, string> = { 'User-Agent': USER_AGENT };
  if (token) headers.Authorization = `Bearer ${token}`;
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
  try {
    return await fetch(`${opts.baseUrl ?? DEFAULT_BASE_URL}${path}`, { headers, signal });
  } catch (err) {
    if (opts.signal?.aborted) throw err;
    if (timeout.aborted) throw new Error(`Couldn't reach Hugging Face: no answer within ${timeoutMs / 1000} s`);
    const cause = (err as Error & { cause?: Error }).cause?.message ?? (err as Error).message;
    throw new Error(`Couldn't reach Hugging Face: ${cause}`);
  }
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
