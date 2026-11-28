import { convert } from 'html-to-text';
import { z } from 'zod';
import type { Config } from '../config';
import { guardedFetch, isPrivateHost, type Net, PRIVATE_TARGET } from './netguard';
import { defineTool, truncate } from './registry';

const UA = 'quail/0.1 (local assistant)';

export type SearchProvider = 'ollama' | 'brave' | 'firecrawl' | 'searxng' | 'duckduckgo';

export function searchProvider(c: Config): SearchProvider | undefined {
  const p = c.web.provider;
  if (p === 'none') return;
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
  throw new Error(
    'Web search is not configured. Set OLLAMA_API_KEY, BRAVE_API_KEY or FIRECRAWL_API_KEY, or web.searxngUrl in the quail config.',
  );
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
    headers: { 'User-Agent': 'Mozilla/5.0 (compatible; quail)', 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ q: query }).toString(),
    signal,
  });
  if (!r.ok) throw new Error(`DuckDuckGo: HTTP ${r.status}`);
  const html = await r.text();
  const hits = parseDuckDuckGoLite(html, n);
  if (!hits.length && /anomaly|captcha/i.test(html))
    throw new Error(
      'DuckDuckGo is rate-limiting this machine. Try again shortly, or run `quail setup search` to configure another provider.',
    );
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
  label: (a) => a.query,
  async run({ query, max_results = 5 }, ctx) {
    const hits = await search(ctx.config, query, Math.min(max_results, 10), ctx.signal);
    if (!hits.length) return { output: 'No results.', summary: 'no results' };
    const out = hits
      .map((h, i) => `${i + 1}. ${h.title}\n   ${h.url}\n   ${truncate(h.snippet.replace(/\s+/g, ' '), 400)}`)
      .join('\n\n');
    return {
      output: out,
      summary: `${hits.length} results`,
      display: hits.map((h) => `${h.title} — ${h.url}`).join('\n'),
    };
  },
});

/**
 * Fetch a page and reduce it to readable text. Local and private addresses are refused unless `privateApproved`
 * (the user approved this URL; see guardedFetch), and redirects or DNS answers that lead into them are refused.
 */
export async function fetchReadable(
  url: string,
  signal: AbortSignal,
  opts: { privateApproved?: boolean; net?: Net } = {},
): Promise<{ title: string; text: string }> {
  const r = await guardedFetch(
    url,
    {
      headers: {
        'User-Agent': UA,
        Accept: 'text/html,application/xhtml+xml,text/plain,application/json;q=0.9,*/*;q=0.5',
      },
      signal: AbortSignal.any([signal, AbortSignal.timeout(25000)]),
    },
    { privateApproved: opts.privateApproved ?? false, net: opts.net },
  );
  if (!r.ok) throw new Error(`HTTP ${r.status} ${r.statusText}`);
  const type = r.headers.get('content-type') ?? '';
  const body = await r.text();
  if (!/html/i.test(type)) return { title: url, text: body };
  const title = body.match(/<title[^>]*>([^<]*)<\/title>/i)?.[1]?.trim() ?? url;
  const text = convert(body, {
    wordwrap: false,
    baseElements: { selectors: ['article', 'main', 'body'] },
    selectors: [
      { selector: 'a', options: { ignoreHref: true } },
      { selector: 'img', format: 'skip' },
      { selector: 'nav', format: 'skip' },
      { selector: 'footer', format: 'skip' },
      { selector: 'header', format: 'skip' },
      { selector: 'aside', format: 'skip' },
      { selector: 'script', format: 'skip' },
      { selector: 'style', format: 'skip' },
      { selector: 'form', format: 'skip' },
    ],
  });
  return { title, text: text.replace(/\n{3,}/g, '\n\n').trim() };
}

/** fetch_url accepts a bare host such as `example.com/page` and reads it over https. */
const withScheme = (url: string) => (/^https?:\/\//i.test(url) ? url : `https://${url}`);

/** Why fetching this URL needs the user's OK even in auto mode, or undefined for a public URL. */
function privateTargetReason(url: string): string | undefined {
  try {
    return isPrivateHost(new URL(withScheme(url)).hostname) ? PRIVATE_TARGET : undefined;
  } catch {
    return; // not a URL: run() fails on the same parse before touching the network
  }
}

export const fetchUrlTool = defineTool({
  name: 'fetch_url',
  description: 'Fetch a web page and return its readable text.',
  schema: z.object({ url: z.string().describe('Full http(s) URL') }),
  risk: 'network',
  label: (a) => a.url,
  alwaysAsk: (a) => privateTargetReason(a.url),
  async run({ url }, ctx) {
    // alwaysAsk made the user approve a local or private URL before run() is reached, so it may be fetched.
    const { title, text } = await fetchReadable(withScheme(url), ctx.signal, { privateApproved: true });
    return {
      output: `# ${title}\n\n${truncate(text, 12000)}`,
      summary: `${title.slice(0, 60)} · ${text.length.toLocaleString()} chars`,
    };
  },
});
