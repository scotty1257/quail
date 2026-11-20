import { convert } from 'html-to-text';
import { z } from 'zod';
import type { Config } from '../config';
import { defineTool, truncate } from './registry';

const UA = 'quail/0.1 (local assistant)';

export type SearchProvider = 'ollama' | 'brave' | 'searxng';

export function searchProvider(c: Config): SearchProvider | undefined {
  const p = c.web.provider;
  if (p === 'none') return;
  if (p === 'ollama' || (p === 'auto' && process.env.OLLAMA_API_KEY)) return process.env.OLLAMA_API_KEY ? 'ollama' : undefined;
  if (p === 'brave' || (p === 'auto' && process.env.BRAVE_API_KEY)) return process.env.BRAVE_API_KEY ? 'brave' : undefined;
  if (p === 'searxng' || (p === 'auto' && c.web.searxngUrl)) return c.web.searxngUrl ? 'searxng' : undefined;
}

export interface Hit {
  title: string;
  url: string;
  snippet: string;
}

export async function search(c: Config, query: string, n: number, signal: AbortSignal): Promise<Hit[]> {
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
  if (provider === 'searxng') {
    const r = await fetch(`${c.web.searxngUrl.replace(/\/$/, '')}/search?format=json&q=${encodeURIComponent(query)}`, {
      headers: { 'User-Agent': UA },
      signal: timeout,
    });
    if (!r.ok) throw new Error(`SearXNG: HTTP ${r.status}`);
    const j = (await r.json()) as { results: { title: string; url: string; content: string }[] };
    return j.results.slice(0, n).map((x) => ({ title: x.title, url: x.url, snippet: x.content }));
  }
  throw new Error('Web search is not configured. Set OLLAMA_API_KEY or BRAVE_API_KEY, or web.searxngUrl in the quail config.');
}

const stripTags = (s: string) => s.replace(/<[^>]+>/g, '');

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
    const out = hits.map((h, i) => `${i + 1}. ${h.title}\n   ${h.url}\n   ${truncate(h.snippet.replace(/\s+/g, ' '), 400)}`).join('\n\n');
    return { output: out, summary: `${hits.length} results`, display: hits.map((h) => `${h.title} — ${h.url}`).join('\n') };
  },
});

export async function fetchReadable(url: string, signal: AbortSignal): Promise<{ title: string; text: string }> {
  const r = await fetch(url, {
    headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml,text/plain,application/json;q=0.9,*/*;q=0.5' },
    redirect: 'follow',
    signal: AbortSignal.any([signal, AbortSignal.timeout(25000)]),
  });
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

export const fetchUrlTool = defineTool({
  name: 'fetch_url',
  description: 'Fetch a web page and return its readable text.',
  schema: z.object({ url: z.string().describe('Full http(s) URL') }),
  risk: 'network',
  label: (a) => a.url,
  async run({ url }, ctx) {
    if (!/^https?:\/\//i.test(url)) url = `https://${url}`;
    const { title, text } = await fetchReadable(url, ctx.signal);
    return { output: `# ${title}\n\n${truncate(text, 12000)}`, summary: `${title.slice(0, 60)} · ${text.length.toLocaleString()} chars` };
  },
});
