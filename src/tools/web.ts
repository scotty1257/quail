import { convert, type DomNode, type FormatCallback } from 'html-to-text';
import { z } from 'zod';
import { advice } from '../advice';
import type { Config } from '../config';
import { storedKey } from '../config/credentials';
import { buildPageCard, type PageCard } from '../interaction/card';
import { buildSources } from '../interaction/citations';
import { countOf } from '../util/count';
import { USER_AGENT } from '../util/http';
import { FetchRefused, guardedFetch, isPrivateHost, type Net, PRIVATE_TARGET, systemNet } from './netguard';
import { type PageMeta, pageMeta, writtenTitle } from './pagemeta';
import { defineTool, givenNumber, type ToolResult, traitsFor, truncate } from './registry';

const UA = USER_AGENT;

export type SearchProvider = 'tinyfish' | 'ollama' | 'brave' | 'firecrawl' | 'searxng' | 'duckduckgo';

/**
 * The TinyFish search key: TINYFISH_API_KEY, else the one `quail setup tinyfish` saved in credentials.json. Read on
 * every call, so a key saved or removed while quail runs counts from the next search.
 */
export function tinyfishKey(): string | undefined {
  return process.env.TINYFISH_API_KEY || storedKey('tinyfish');
}

/**
 * The provider web search uses: the configured one when its key or server is set, or in `auto` the first that is
 * (TinyFish, Ollama, Brave, Firecrawl, SearXNG), falling back to keyless DuckDuckGo. Undefined means search is off.
 */
export function searchProvider(c: Config): SearchProvider | undefined {
  const p = c.web.provider;
  if (p === 'none') return;
  if (p === 'tinyfish' || p === 'auto') {
    if (tinyfishKey()) return 'tinyfish';
    if (p === 'tinyfish') return;
  }
  if (p === 'ollama' || (p === 'auto' && process.env.OLLAMA_API_KEY))
    return process.env.OLLAMA_API_KEY ? 'ollama' : undefined;
  if (p === 'brave' || (p === 'auto' && process.env.BRAVE_API_KEY))
    return process.env.BRAVE_API_KEY ? 'brave' : undefined;
  if (p === 'firecrawl' || (p === 'auto' && process.env.FIRECRAWL_API_KEY))
    return process.env.FIRECRAWL_API_KEY ? 'firecrawl' : undefined;
  if (p === 'searxng' || (p === 'auto' && c.web.searxngUrl)) return c.web.searxngUrl ? 'searxng' : undefined;
  // No key or server configured: DuckDuckGo's lite page works without one.
  return 'duckduckgo';
}

export interface Hit {
  title: string;
  url: string;
  snippet: string;
}

/** Search with the configured provider; only hits with a valid http(s) URL come back. */
export async function search(c: Config, query: string, n: number, signal: AbortSignal): Promise<Hit[]> {
  return webHits(await searchProviderHits(c, query, n, signal));
}

async function searchProviderHits(c: Config, query: string, n: number, signal: AbortSignal): Promise<Hit[]> {
  const provider = searchProvider(c);
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(20000)]);
  if (provider === 'tinyfish') return (await tinyfishSearch(tinyfishKey() ?? '', query, timeout)).slice(0, n);
  if (provider === 'ollama') {
    const r = await fetch('https://ollama.com/api/web_search', {
      method: 'POST',
      headers: { Authorization: `Bearer ${process.env.OLLAMA_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ query, max_results: n }),
      signal: timeout,
    });
    if (!r.ok) throw new Error(`Ollama web search: HTTP ${r.status}`);
    const j = (await r.json()) as { results: { title: string; url: string; content: string }[] };
    return j.results.map((x) => ({ title: x.title, url: x.url, snippet: x.content }));
  }
  if (provider === 'brave') {
    const r = await fetch(`https://api.search.brave.com/res/v1/web/search?count=${n}&q=${encodeURIComponent(query)}`, {
      headers: { 'X-Subscription-Token': process.env.BRAVE_API_KEY!, Accept: 'application/json' },
      signal: timeout,
    });
    if (!r.ok) throw new Error(`Brave search: HTTP ${r.status}`);
    const j = (await r.json()) as { web?: { results: { title: string; url: string; description: string }[] } };
    return (j.web?.results ?? []).map((x) => ({ title: x.title, url: x.url, snippet: stripTags(x.description) }));
  }
  if (provider === 'firecrawl') {
    const r = await fetch('https://api.firecrawl.dev/v2/search', {
      method: 'POST',
      headers: { Authorization: `Bearer ${process.env.FIRECRAWL_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ query, limit: n }),
      signal: timeout,
    });
    if (!r.ok)
      throw new Error(
        `Firecrawl search: HTTP ${r.status}${r.status === 401 ? ' (check FIRECRAWL_API_KEY)' : r.status === 402 ? ' (out of credits)' : ''}`,
      );
    return firecrawlHits(await r.json());
  }
  if (provider === 'searxng') {
    const r = await fetch(`${c.web.searxngUrl.replace(/\/$/, '')}/search?format=json&q=${encodeURIComponent(query)}`, {
      headers: { 'User-Agent': UA },
      signal: timeout,
    });
    if (!r.ok) throw new Error(`SearXNG: HTTP ${r.status}`);
    const j = (await r.json()) as { results: { title: string; url: string; content: string }[] };
    return j.results.slice(0, n).map((x) => ({ title: x.title, url: x.url, snippet: x.content }));
  }
  if (provider === 'duckduckgo') return duckduckgo(query, n, timeout);
  throw new Error(`Web search is not configured. ${advice('searchOff')}`);
}

/** What to do about a TinyFish error status, as a suffix for the error message. */
function tinyfishHint(status: number): string {
  if (status === 401) return ` (${advice('tinyfishKey')})`;
  if (status === 402) return ' (out of credits)';
  if (status === 429) return " (over the rate limit or today's free allowance, which resets at 00:00 UTC)";
  return '';
}

/**
 * Whether a key can go in the X-API-Key header: printable ASCII only. fetch quotes a header value with a newline
 * verbatim in its error, and that error would reach the model (and, on quail web, a remote provider), so a key with
 * any other character is refused before a request rather than echoed.
 */
export function tinyfishKeyUsable(key: string): boolean {
  return /^[\x21-\x7e]+$/.test(key);
}

/**
 * One page of TinyFish results for `query` with this key. A failed request throws an Error carrying the HTTP `status`,
 * so `quail setup tinyfish` can word a rejected key its own way. A key that can't be sent throws without a request,
 * and the message never includes the key.
 */
export async function tinyfishSearch(key: string, query: string, signal: AbortSignal): Promise<Hit[]> {
  if (!tinyfishKeyUsable(key))
    throw new Error(`TinyFish search: the API key has a character an API key can't contain (${advice('tinyfishKey')})`);
  const r = await fetch(`https://api.search.tinyfish.ai/?query=${encodeURIComponent(query)}`, {
    headers: { 'X-API-Key': key, Accept: 'application/json' },
    signal,
  });
  if (!r.ok)
    throw Object.assign(new Error(`TinyFish search: HTTP ${r.status}${tinyfishHint(r.status)}`), { status: r.status });
  return tinyfishHits(await r.json());
}

type TinyFishResult = { title?: string; url?: string; snippet?: string };
/** TinyFish answers `{ results: [{ position, site_name, title, url, snippet }] }`, ten a page with no count to ask for. */
export function tinyfishHits(j: unknown): Hit[] {
  const rows = (j as { results?: TinyFishResult[] } | null)?.results;
  if (!Array.isArray(rows)) return [];
  return rows
    .filter((x) => typeof x?.url === 'string' && x.url)
    .map((x) => ({ title: x.title || x.url!, url: x.url!, snippet: x.snippet ?? '' }));
}

type FirecrawlResult = { title?: string; url?: string; description?: string; markdown?: string };
/** Firecrawl's v2 search answers `data: { web: [...] }`; v1 answered `data: [...]`. */
export function firecrawlHits(j: unknown): Hit[] {
  const data = (j as { data?: FirecrawlResult[] | { web?: FirecrawlResult[] } }).data;
  const rows = Array.isArray(data) ? data : (data?.web ?? []);
  return rows
    .filter((x) => x.url)
    .map((x) => ({ title: x.title ?? x.url!, url: x.url!, snippet: x.description ?? x.markdown?.slice(0, 300) ?? '' }));
}

const stripTags = (s: string) => s.replace(/<[^>]+>/g, '');

const decodeEntities = (s: string) =>
  s
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&');

const clean = (s: string) => decodeEntities(stripTags(s)).replace(/\s+/g, ' ').trim();

/**
 * DuckDuckGo redirect links (//duckduckgo.com/l/?uddg=…) point at the real URL. The page is scraped, so a bad `%`
 * sequence is possible: that link is dropped (returns undefined) rather than failing the whole search.
 */
function unwrapDdg(href: string): string | undefined {
  const url = decodeEntities(href);
  const m = url.match(/[?&]uddg=([^&]+)/);
  if (!m) return url.startsWith('//') ? `https:${url}` : url;
  try {
    return decodeURIComponent(m[1]);
  } catch {
    return undefined;
  }
}

/**
 * Keep the hits whose URL parses as http or https. Results come from scraped pages and third-party APIs, and a
 * caller that reads the hostname (grounding's label) or fetches the page would otherwise fail on one bad entry.
 */
export function webHits(hits: Hit[]): Hit[] {
  return hits.filter((h) => {
    try {
      return ['http:', 'https:'].includes(new URL(h.url).protocol);
    } catch {
      return false;
    }
  });
}

/** Parse DuckDuckGo's lite results page (no API key needed). */
export function parseDuckDuckGoLite(html: string, n: number): Hit[] {
  const hits: Hit[] = [];
  const linkRe = /<a[^>]*href="([^"]+)"[^>]*class=['"]result-link['"][^>]*>([\s\S]*?)<\/a>/g;
  const links = [...html.matchAll(linkRe)];
  for (let i = 0; i < links.length && hits.length < n; i++) {
    const [, href, title] = links[i];
    // The snippet sits between this link and the next one.
    const between = html.slice(links[i].index, links[i + 1]?.index ?? html.length);
    const snippet = between.match(/class=['"]result-snippet['"][^>]*>([\s\S]*?)<\/td>/)?.[1] ?? '';
    const url = unwrapDdg(href);
    // Skip sponsored results, which go through DuckDuckGo's ad redirect.
    if (!url || /duckduckgo\.com\/y\.js|[?&]ad_provider=/.test(url)) continue;
    const [hit] = webHits([{ title: clean(title), url, snippet: clean(snippet) }]);
    if (hit) hits.push(hit);
  }
  return hits;
}

async function duckduckgo(query: string, n: number, signal: AbortSignal): Promise<Hit[]> {
  const r = await fetch('https://lite.duckduckgo.com/lite/', {
    method: 'POST',
    headers: { 'User-Agent': UA, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ q: query }).toString(),
    signal,
  });
  if (!r.ok) throw new Error(`DuckDuckGo: HTTP ${r.status}`);
  const html = await r.text();
  const hits = parseDuckDuckGoLite(html, n);
  if (!hits.length && /anomaly|captcha/i.test(html))
    throw new Error(`DuckDuckGo is rate-limiting this machine. ${advice('searchLimited')}`);
  return hits;
}

export const webSearchTool = defineTool({
  name: 'web_search',
  description: 'Search the web. Returns titles, URLs and snippets. Use fetch_url to read a result.',
  schema: z.object({
    query: z.string().describe('Search query'),
    max_results: z.number().optional().describe('Default 5'),
  }),
  risk: 'network',
  traits: traitsFor({}),
  label: (a) => a.query,
  async run({ query, max_results }, ctx) {
    // Rounded up to a whole number, because some providers get it as it is.
    const count = Math.min(Math.ceil(givenNumber(max_results) ?? 5), 10);
    const hits = await search(ctx.config, query, count, ctx.signal);
    if (!hits.length) return { output: 'No results.', summary: 'no results' };
    const out = hits
      .map((h, i) => `${i + 1}. ${h.title}\n   ${h.url}\n   ${truncate(h.snippet.replace(/\s+/g, ' '), 400)}`)
      .join('\n\n');
    return {
      output: out,
      summary: countOf(hits.length, 'result'),
      display: hits.map((h) => `${h.title} — ${h.url}`).join('\n'),
      sources: buildSources(hits),
    };
  },
});

/** Why fetching a page failed: fetch_url's message and summary say it, and telemetry records it (agent/failures.ts). */
export type FetchFailure = 'http_status' | 'timeout' | 'blocked' | 'bad_url' | 'empty_page' | 'bot_check' | 'not_text';

/** A fetch that failed for a reason the model can act on; `status` is the HTTP code for `http_status`. */
export class FetchError extends Error {
  constructor(
    readonly kind: FetchFailure,
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

/** Options for one fetch. `timeoutMs` exists so a test can shorten the limit. */
export interface FetchOptions {
  privateApproved?: boolean;
  net?: Net;
  timeoutMs?: number;
}

/** How long a page gets to answer and send its body before the fetch gives up. */
const FETCH_TIMEOUT_MS = 25000;

/**
 * Most of a page's bytes that are read. fetch_url keeps about 12 000 characters of text, so a larger page is only
 * sampled: the cap bounds the memory and the parse time a multi-megabyte page would otherwise cost.
 */
const MAX_PAGE_BYTES = 2 * 1024 * 1024;

/**
 * An HTML page with scripts and less readable text than this is treated as empty: in practice an app shell (`<div
 * id="root">`) that needs JavaScript to show anything. A short page without scripts (a stub, a notice, a local
 * server's "Build 412: failed") is still an answer, so it is returned.
 */
const MIN_READABLE_CHARS = 200;

/** Below this much text a page is checked for the marks of a bot check, scripts or not. */
const NEARLY_EMPTY_CHARS = 40;

const hasScripts = (html: string) => /<script\b/i.test(html);

/** True when an HTML page's text is too little to use: an app shell that needs JavaScript, or nothing at all. */
function looksEmpty(html: string, text: string): boolean {
  return !text || (text.length < MIN_READABLE_CHARS && hasScripts(html));
}

/**
 * What page a response body is read as. Search results link PDFs, images and archives, and a small model handed
 * binary bytes as text tries to summarize them, so any other type is refused. Pass the body only when the type is
 * empty: a Content-Type that is present is decided from the header alone, so the caller can refuse before reading.
 */
export function readableKind(type: string, body: string): 'html' | 'text' | undefined {
  if (/html/i.test(type)) return 'html';
  if (type) return /^(text\/|application\/(json|javascript|xml)|.*\+(json|xml))/i.test(type) ? 'text' : undefined;
  // No Content-Type: many servers omit it, so sniff the start of the body for an HTML document.
  return /^<(!doctype html|html[\s>])/i.test(body.trimStart()) ? 'html' : 'text';
}

/** What fetch_url says when a response is not a page it can read, such as a PDF or an image. */
function notTextMessage(url: string, type: string): string {
  return `${url} is ${type}, not a web page, so fetch_url can't read it. Use web_search to find a page about it instead.`;
}

/** What an HTTP error status says to the model. A 404 steers it to search, since small models invent URLs. */
function httpStatusMessage(url: string, r: Response): string {
  const status = `HTTP ${r.status}${r.statusText ? ` ${r.statusText}` : ''}`;
  if (r.status === 404 || r.status === 410)
    return [
      `${url} answered ${status}: that address doesn't exist.`,
      "Don't guess another URL. Use web_search to find the page.",
    ].join('\n');
  const next =
    r.status >= 500
      ? 'The site has a problem. Try again later, or use web_search to find another source.'
      : 'Use web_search to find another source.';
  return [`${url} answered ${status}.`, next].join('\n');
}

/**
 * Whether a response that already failed (an error status, or an HTML page that looks empty) carries a bot-protection
 * service's header. Cloudflare sends `cf-mitigated: challenge` and AWS WAF sends `x-amzn-waf-action` only when they
 * challenge a request; AWS's challenge comes as HTTP 202 (mapquest.com, measured), which fetch counts as ok. DataDome
 * sends `x-datadome` on every response from a site it protects, readable pages and real 404s included, so on an error
 * status it counts only with 403, the status DataDome blocks with (yelp.com, nytimes.com).
 */
function botCheckHeaders(r: Response): boolean {
  const h = r.headers;
  if (h.get('cf-mitigated')?.toLowerCase() === 'challenge' || h.has('x-amzn-waf-action')) return true;
  return h.has('x-datadome') && (r.ok || r.status === 403);
}

/**
 * Marks a bot-check page carries in its HTML, for the ones that come back as HTTP 200 with no telling header. They
 * are looked for only in a page that already looks empty, so an article that mentions one is still read.
 */
const BOT_CHECK_MARKERS: RegExp[] = [
  /name=["']js_challenge["']/i, // reddit's challenge form
  /challenges\.cloudflare\.com/i, // Cloudflare's challenge and Turnstile scripts
  /<title>\s*Just a moment(\.\.\.|…)\s*<\/title>/i, // Cloudflare's interstitial
  /captcha-delivery\.com/i, // DataDome's captcha
  /\bpx-captcha\b/i, // PerimeterX (HUMAN)
];

/** Whether an HTML page that looks empty is a bot check rather than an app shell that needs JavaScript. */
function botCheckPage(html: string): boolean {
  return BOT_CHECK_MARKERS.some((marker) => marker.test(html));
}

/**
 * What fetch_url says when a site turns it away with a bot check. Retrying the URL or the site's other pages gets
 * the same answer, so it steers the model to the search snippet or another result instead.
 */
function botCheckMessage(url: string): string {
  const site = new URL(url).hostname;
  return [
    `${url} answered with a bot check meant for browsers, so fetch_url can't read this page. Fetching it again, or other pages on ${site}, will get the same answer.`,
    'Use the web_search snippet you already have for this result, or fetch a different result.',
  ].join('\n');
}

/** One page as fetch_url reads it. `meta` is there for an HTML page from a public address, which gets a card. */
export interface ReadablePage {
  title: string;
  text: string;
  cut: boolean;
  meta?: PageMeta;
}

/**
 * Fetch a page and reduce it to readable text. Local and private addresses are refused unless `privateApproved`
 * (the user approved this URL; see guardedFetch), and redirects or DNS answers that lead into them are refused.
 * Throws FetchError for the failures fetch_url explains: a bad URL, a refusal, an HTTP error, a bot check, a timeout,
 * or an HTML page with nothing to read.
 */
export async function fetchReadable(url: string, signal: AbortSignal, opts: FetchOptions = {}): Promise<ReadablePage> {
  try {
    new URL(url);
  } catch {
    throw new FetchError(
      'bad_url',
      `"${url}" isn't a valid web address. Give a full URL such as https://example.com/page.`,
    );
  }
  const limit = opts.timeoutMs ?? FETCH_TIMEOUT_MS;
  const timeout = AbortSignal.timeout(limit);
  try {
    return await readPage(url, AbortSignal.any([signal, timeout]), opts);
  } catch (e) {
    if (e instanceof FetchError) throw e;
    if (e instanceof FetchRefused) throw new FetchError('blocked', e.message);
    if (timeout.aborted && !signal.aborted)
      throw new FetchError(
        'timeout',
        `${url} took too long to answer (over ${Math.round(limit / 1000)} s), so quail stopped waiting. Try another source.`,
      );
    throw e;
  }
}

/**
 * One fetch of a parsed URL: the page's title and readable text, or a FetchError for an HTTP error, a bot check or an
 * empty page.
 */
async function readPage(url: string, signal: AbortSignal, opts: FetchOptions): Promise<ReadablePage> {
  // The response of a pinned or manual request doesn't say where it came from, so the last address asked is noted.
  let final = new URL(url);
  const net = opts.net ?? systemNet;
  const noting: Net = {
    resolve: net.resolve,
    request: (to, init, pinned) => {
      final = to;
      return net.request(to, init, pinned);
    },
  };
  const r = await guardedFetch(
    url,
    {
      headers: {
        'User-Agent': UA,
        Accept: 'text/html,application/xhtml+xml,text/plain,application/json;q=0.9,*/*;q=0.5',
      },
      signal,
    },
    { privateApproved: opts.privateApproved ?? false, net: noting },
  );
  if (!r.ok) {
    await r.body?.cancel();
    if (botCheckHeaders(r)) throw new FetchError('bot_check', botCheckMessage(url));
    throw new FetchError('http_status', httpStatusMessage(url, r), r.status);
  }
  const type = r.headers.get('content-type') ?? '';
  if (type && !readableKind(type, '')) {
    await r.body?.cancel();
    throw new FetchError('not_text', notTextMessage(url, type));
  }
  const { bytes, cut } = await readBodyBytes(r);
  const body = decodePage(bytes, type);
  if (readableKind(type, body) !== 'html') return { title: url, text: body, cut };
  const text = htmlText(body);
  const empty = looksEmpty(body, text);
  if ((empty || text.length < NEARLY_EMPTY_CHARS) && (botCheckHeaders(r) || botCheckPage(body)))
    throw new FetchError('bot_check', botCheckMessage(url));
  // A page on this machine or the private network is the user's own, not something read off the web: no card.
  const meta = isPrivateHost(final.hostname) ? undefined : pageMeta(body, final, writtenTitle(body));
  if (!empty) return { title: htmlTitle(body) || url, text, cut, meta };
  const problem = hasScripts(body)
    ? `almost no readable text (${text.length} characters): the page seems to need JavaScript, which fetch_url can't run.`
    : 'no readable text: the page is empty.';
  throw new FetchError('empty_page', `${url} has ${problem}\nUse web_search to find another source.`);
}

/**
 * The body's first MAX_PAGE_BYTES, read as a stream so the rest is never downloaded. `cut` is true when the body
 * was longer; the reader is cancelled then, which closes the connection.
 */
async function readBodyBytes(r: Response): Promise<{ bytes: Uint8Array; cut: boolean }> {
  const reader = r.body?.getReader();
  if (!reader) return { bytes: new Uint8Array(0), cut: false };
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return { bytes: joinChunks(chunks, size), cut: false };
    chunks.push(value);
    size += value.byteLength;
    if (size > MAX_PAGE_BYTES) {
      await reader.cancel();
      return { bytes: joinChunks(chunks, size).subarray(0, MAX_PAGE_BYTES), cut: true };
    }
  }
}

function joinChunks(chunks: Uint8Array[], size: number): Uint8Array {
  const out = new Uint8Array(size);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

/** How far into the body to look for a `<meta>` charset: the head of a page, where the declaration sits. */
const SNIFF_BYTES = 2048;

/** Matches `charset=…` in a Content-Type value, and a `<meta charset="…">` or `content="…; charset=…"` tag. */
const HEADER_CHARSET = /charset\s*=\s*["']?([^"';\s]+)/i;
const META_CHARSET = /<meta[^>]+charset\s*=\s*["']?\s*([\w.:-]+)/i;

/**
 * The text of a response body in the charset it declares: the Content-Type's `charset=`, else a `<meta>` in the first
 * 2 KB, else UTF-8. Old sites still send latin-1 pages, which decoded as UTF-8 come out with replacement characters.
 * An unknown label makes TextDecoder throw, so it falls back to UTF-8 rather than failing the page.
 */
export function decodePage(bytes: Uint8Array, type: string): string {
  const label = type.match(HEADER_CHARSET)?.[1] ?? sniffedCharset(bytes) ?? 'utf-8';
  try {
    return new TextDecoder(label).decode(bytes);
  } catch {
    return new TextDecoder('utf-8').decode(bytes);
  }
}

/** The charset a `<meta>` tag in the head declares. Read as latin-1, so the sniff never fails on binary bytes. */
function sniffedCharset(bytes: Uint8Array): string | undefined {
  const head = new TextDecoder('latin1').decode(bytes.subarray(0, SNIFF_BYTES));
  return head.match(META_CHARSET)?.[1];
}

/** The page's `<title>` on one line, with its entities (`&amp;`, `&mdash;`) as characters. */
function htmlTitle(html: string): string {
  return convert(writtenTitle(html) ?? '', { wordwrap: false })
    .replace(/\s+/g, ' ')
    .trim();
}

/** What stands beside a page's content. */
const BESIDE = ['nav', 'aside', 'footer'];

/**
 * The readable text of an HTML page, from the narrowest part that has its content: its articles, else its main part,
 * else the body. Reading more than that fills the 12 000 characters fetch_url keeps with menus and related links.
 */
function htmlText(html: string): string {
  const main = partText(html, ['main', '[role=main]']);
  const headed = headlineInArticle(html);
  if (headed || !main) {
    const articles = partText(html, ['article']);
    if (!looksEmpty(html, articles) && (headed || articlesHoldTheProse(html)))
      return headed ? articles : partText(html, ['h1', 'article']);
  }
  return looksEmpty(html, main) ? toText(html, { base: ['body'] }) : main;
}

/** The text of the elements `selectors` match, in page order, except those in a part that stands beside the content. */
const partText = (html: string, selectors: string[], skip?: string[]) =>
  toText(html, { base: [...selectors, ...BESIDE], header: 'storyHeader', skip });

/** Whether an article has the page's headline in it, so nothing above the article is needed. */
function headlineInArticle(html: string): boolean {
  let open = 0;
  for (const [tag] of html.matchAll(/<\/?article\b|<h1\b/gi)) {
    if (/h1$/i.test(tag)) {
      if (open > 0) return true;
    } else open += tag.startsWith('</') ? -1 : 1;
  }
  return false;
}

/**
 * Whether at least half of the page's running text is in its articles. When it isn't, they are teasers beside a story
 * that isn't marked up as an article. Links and lists don't count: they are what a menu is made of.
 */
function articlesHoldTheProse(html: string): boolean {
  const skip = ['a', 'ul'];
  return partText(html, ['article'], skip).length * 2 >= toText(html, { base: ['body'], skip }).length;
}

/** What html-to-text leaves out of any part of a page. */
const SKIPPED = [
  'img',
  ...BESIDE,
  'script',
  'style',
  // Not the form itself: ASP.NET WebForms wraps a whole page in one. Its controls are what add nothing to read.
  'select',
  'textarea',
  'button',
  'datalist',
];

/** Take the lists out of an element, however deep. */
function dropLists(el: DomNode): void {
  el.children = el.children?.filter((child) => child.name !== 'ul');
  el.children?.forEach(dropLists);
}

/** A story's own `<header>`: its headline and byline, without lists. Wikipedia keeps an article's 200 languages there. */
const storyHeader: FormatCallback = (el, walk, builder) => {
  dropLists(el);
  builder.openBlock({ leadingLineBreaks: 1 });
  walk(el.children, builder);
  builder.closeBlock({ trailingLineBreaks: 1 });
};

/**
 * The text of the `base` elements, in page order, or of the whole page when it has none of them and is read as a
 * body. A `<header>` is the site's own and left out, unless `header` says it is a story's.
 */
function toText(html: string, o: { base: string[]; header?: 'storyHeader'; skip?: string[] }): string {
  const text = convert(html, {
    wordwrap: false,
    baseElements: { selectors: o.base, orderBy: 'occurrence', returnDomByDefault: o.base[0] === 'body' },
    formatters: { storyHeader },
    selectors: [
      { selector: 'a', options: { ignoreHref: true } },
      { selector: 'header', format: o.header ?? 'skip' },
      ...[...SKIPPED, ...(o.skip ?? [])].map((selector) => ({ selector, format: 'skip' })),
    ],
  });
  return text.replace(/\n{3,}/g, '\n\n').trim();
}

/** fetch_url's fixed summary per failure; classifyCall in agent/failures.ts reads these to record the kind. */
function failureSummary(e: FetchError): string {
  if (e.kind === 'http_status') return `HTTP ${e.status}`;
  return {
    timeout: 'timed out',
    blocked: 'blocked',
    bad_url: 'bad URL',
    empty_page: 'no readable text',
    bot_check: 'bot check',
    not_text: 'not a web page',
  }[e.kind];
}

/** Words a minute an adult reads prose at, for the card's reading time. */
const WORDS_PER_MINUTE = 230;

/** The page card for a read page, its words counted over all the text, not only what the model gets of it. */
function pageCard({ meta, text, cut }: ReadablePage): PageCard | undefined {
  if (!meta) return undefined;
  const words = text.match(/\S+/g)?.length ?? 0;
  const minutes = Math.max(1, Math.round(words / WORDS_PER_MINUTE));
  return buildPageCard({ ...meta, words, minutes, ...(cut ? { cut } : {}) });
}

/**
 * fetch_url's result for one URL: the page text, or a failure the model can act on. Other errors (a failed DNS
 * lookup, a dropped connection) propagate and become the tool's error.
 */
export async function readUrl(url: string, signal: AbortSignal, opts: FetchOptions = {}): Promise<ToolResult> {
  try {
    const page = await fetchReadable(url, signal, opts);
    const { title, text, cut } = page;
    const card = pageCard(page);
    const note = cut ? `\n\n(page cut at ${MAX_PAGE_BYTES / (1024 * 1024)} MB)` : '';
    return {
      output: `# ${title}\n\n${truncate(text, 12000)}${note}`,
      summary: `${title.slice(0, 60)} · ${text.length.toLocaleString()} chars`,
      ...(card ? { card } : {}),
    };
  } catch (e) {
    if (!(e instanceof FetchError)) throw e;
    return { output: e.message, isError: true, summary: failureSummary(e) };
  }
}

/** The wrappers a model puts around a URL it copied from prose, as [open, close] pairs. */
const URL_WRAPPERS: [string, string][] = [
  ['<', '>'],
  ['"', '"'],
  ["'", "'"],
  ['`', '`'],
];

/**
 * The URL a model meant, from the text it wrote. Small models copy URLs out of prose, so the string often carries
 * what surrounds it: a matching pair of `<>`, quotes or backticks, or a trailing `.`, `,`, `;` or `)`. A `)` stays
 * when the URL opens its own `(`, as in a Wikipedia title (`A_(b)`). Only what can't belong to the URL is removed.
 */
export function cleanUrl(raw: string): string {
  let url = raw.trim();
  for (;;) {
    const next = stripTrailingPunctuation(stripWrapper(url));
    if (next === url) return url;
    url = next;
  }
}

function stripWrapper(s: string): string {
  const wrapper = URL_WRAPPERS.find(([open, close]) => s.length >= 2 && s.startsWith(open) && s.endsWith(close));
  return wrapper ? s.slice(1, -1).trim() : s;
}

function stripTrailingPunctuation(s: string): string {
  if (/[.,;]$/.test(s)) return s.slice(0, -1);
  const unmatchedClose = s.endsWith(')') && s.split(')').length > s.split('(').length;
  return unmatchedClose ? s.slice(0, -1) : s;
}

/**
 * fetch_url accepts a bare host such as `example.com/page` and reads it over https, or over http when it is this
 * machine or one on the local network (`localhost:3000`), since a dev server or a router rarely has a certificate.
 */
function withScheme(url: string): string {
  if (/^https?:\/\//i.test(url)) return url;
  const http = `http://${url}`;
  return URL.canParse(http) && isPrivateHost(new URL(http).hostname) ? http : `https://${url}`;
}

/** The URL fetch_url fetches and checks: the model's text cleaned, with the scheme added to a bare host. */
const targetUrl = (raw: string) => withScheme(cleanUrl(raw));

/** Why fetching this URL needs the user's OK even in auto mode, or undefined for a public URL. */
function privateTargetReason(url: string): string | undefined {
  try {
    return isPrivateHost(new URL(targetUrl(url)).hostname) ? PRIVATE_TARGET : undefined;
  } catch {
    return; // not a URL: run() fails on the same parse before touching the network
  }
}

export const fetchUrlTool = defineTool({
  name: 'fetch_url',
  description: 'Fetch a web page and return its readable text.',
  schema: z.object({ url: z.string().describe('Full http(s) URL') }),
  risk: 'network',
  traits: traitsFor({}),
  label: (a) => a.url,
  alwaysAsk: (a) => privateTargetReason(a.url),
  async run({ url }, ctx) {
    // alwaysAsk made the user approve a local or private URL before run() is reached, so it may be fetched.
    return readUrl(targetUrl(url), ctx.signal, { privateApproved: true });
  },
});
