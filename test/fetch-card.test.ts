import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Config } from '../src/config';
import type { PageCard } from '../src/interaction/card';
import type { Net } from '../src/tools/netguard';
import { pageMeta, writtenTitle } from '../src/tools/pagemeta';
import type { ToolContext, ToolResult } from '../src/tools/registry';
import { fetchUrlTool, readUrl } from '../src/tools/web';
import { HOLDS_NOTHING } from './helpers';

const PROSE = `<main><p>${'Quail are small ground-nesting birds. '.repeat(20)}</p></main>`;
const PROSE_WORDS = 100;
const page = (head: string, body = PROSE) => `<html><head>${head}</head><body>${body}</body></html>`;

const PAGES: Record<string, { type?: string; body: string }> = {
  '/og': {
    body: page(
      `<title>Fish &amp; chips &#8212; caf&eacute;</title>
       <meta content="Og words" property="og:description">
       <meta name="description" content="Plain words">
       <meta property='og:site_name' content='The Coop'>
       <meta property="article:published_time" content="2026-03-04T10:00:00Z">`,
      `<time datetime="2020-01-01">then</time>${PROSE}`,
    ),
  },
  '/fallbacks': {
    body: page(
      '<title>Fallbacks</title><META NAME=Description CONTENT="It&#39;s &ldquo;plain&rdquo; &lt;b&gt;">',
      `<time datetime="2025-12-31 09:00">then</time>${PROSE}`,
    ),
  },
  '/bare': { body: page('<title>Bare</title>') },
  '/untitled': { body: page('') },
  '/hostile': { body: page('<title>&#27;]52;c;ZXZpbA==&#7;\x1b[31mRED &#8238;txt.exe</title>') },
  '/hidden': { body: page('<title>&#8238;</title>') },
  '/long': { body: page('<title>Long</title>', `<p>${'word '.repeat(700)}</p>`) },
  '/longer': { body: page('<title>Longer</title>', `<p>${'word '.repeat(6900)}</p>`) },
  '/cut': { body: page('<title>Cut</title>', '<p>word </p>'.repeat(250_000)) },
  '/text': { type: 'text/plain', body: 'Just some words. '.repeat(30) },
  '/pdf': { type: 'application/pdf', body: '%PDF-1.7' },
};

let server: Server;
let port: number;

beforeAll(async () => {
  server = createServer((req, res) => {
    if (req.url === '/moved') return res.writeHead(302, { location: '/bare' }).end();
    const found = PAGES[req.url?.split('?')[0] ?? ''];
    if (!found) return res.writeHead(404).end('no');
    res.writeHead(200, { 'Content-Type': found.type ?? 'text/html; charset=utf-8' }).end(found.body);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  port = (server.address() as AddressInfo).port;
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
});
afterEach(() => vi.unstubAllGlobals());

/** A public name for the local server, so a page read from it is not a private one. */
const net: Net = {
  resolve: async () => ['93.184.216.34'],
  request: (url, init) =>
    fetch(`http://127.0.0.1:${port}${url.pathname}${url.search}`, { ...init, redirect: 'manual' }),
};
const read = (path: string) =>
  readUrl(`http://www.site.example${path}`, new AbortController().signal, { privateApproved: false, net });
const card = async (path: string) => (await read(path)).card as PageCard;

describe('fetch_url carries a page card', () => {
  it('reads Open Graph tags first, in any attribute order and quoting, with entities decoded', async () => {
    // The page calls itself "The Coop": the site is where it really came from.
    expect(await card('/og')).toEqual({
      kind: 'page',
      url: 'http://www.site.example/og',
      site: 'site.example',
      title: 'Fish & chips — café',
      description: 'Og words',
      words: expect.any(Number),
      minutes: 1,
      published: '2026-03-04',
    });
  });

  it('falls back to meta description, the first time element and the host without www', async () => {
    expect(await card('/fallbacks')).toMatchObject({
      site: 'site.example',
      description: "It's “plain” <b>",
      published: '2025-12-31',
    });
  });

  it('leaves out what a page does not say', async () => {
    expect(await card('/bare')).toEqual({
      kind: 'page',
      url: 'http://www.site.example/bare',
      site: 'site.example',
      title: 'Bare',
      words: PROSE_WORDS,
      minutes: 1,
    });
    const untitled = await card('/untitled?token=abc#part');
    expect(untitled.title).toBe('www.site.example/untitled');
    expect(untitled.url).toBe('http://www.site.example/untitled?token=abc#part');
  });

  it('gives the title without what could act on a terminal or turn the line round', async () => {
    const { output, summary } = await read('/hostile');
    expect(output.split('\n')[0]).toBe('# ]52;c;ZXZpbA== [31mRED txt.exe');
    expect(summary).toMatch(/^\]52;c;ZXZpbA== \[31mRED txt\.exe · /);
    // A title of only hidden marks is none, as on the card.
    expect((await read('/hidden')).output.split('\n')[0]).toBe('# http://www.site.example/hidden');
  });

  it('counts the words of the text at 230 a minute', async () => {
    expect(await card('/long')).toMatchObject({ words: 700, minutes: 3 });
    // The model gets only part of this one: the reader would read all of it.
    expect((await read('/longer')).output.length).toBeLessThan(12_500);
    expect(await card('/longer')).toMatchObject({ words: 6900, minutes: 30 });
  });

  it('gives the address the redirects ended at', async () => {
    expect((await card('/moved')).url).toBe('http://www.site.example/bare');
  });

  it('says when only the start of the page was read', async () => {
    expect((await card('/cut')).cut).toBe(true);
  });

  it.each(['/text', '/pdf', '/missing'])('has no card for %s', async (path) => {
    expect((await read(path)).card).toBeUndefined();
  });

  it('has no card for a page on a local address', async () => {
    const r = await readUrl(`http://127.0.0.1:${port}/bare`, new AbortController().signal, { privateApproved: true });
    expect(r.isError).toBeFalsy();
    expect(r.card).toBeUndefined();
  });

  it('comes through the tool call, with the text and the title in both as a reader sees them', async () => {
    vi.stubGlobal('fetch', async () => new Response(PAGES['/og'].body, { headers: { 'content-type': 'text/html' } }));
    const ctx: ToolContext = {
      cwd: '/tmp',
      config: {} as Config,
      signal: new AbortController().signal,
      ...HOLDS_NOTHING,
    };
    const r = (await fetchUrlTool.run({ url: 'http://93.184.216.34/og' }, ctx)) as ToolResult;
    const text = `then\n\n${'Quail are small ground-nesting birds. '.repeat(20).trim()}`;
    expect(r.output).toBe(`# Fish & chips — café\n\n${text}`);
    expect(r.summary).toBe(`Fish & chips — café · ${text.length.toLocaleString()} chars`);
    expect(r.card).toMatchObject({ kind: 'page', url: 'http://93.184.216.34/og', title: 'Fish & chips — café' });
  });
});

describe('fetch_url on a page of unclosed title tags', () => {
  it('reads it in linear time', async () => {
    const body = `${PROSE}${'<title '.repeat(40_000)}`;
    vi.stubGlobal('fetch', async () => new Response(body, { headers: { 'content-type': 'text/html' } }));
    const started = Date.now();
    await readUrl('http://93.184.216.34/', new AbortController().signal);
    expect(Date.now() - started).toBeLessThan(2000);
  });
});

describe('page meta on a hostile page', () => {
  const SIZE = 3_000_000;
  const fill = (piece: string) => piece.repeat(Math.ceil(SIZE / piece.length));

  it.each([
    ['unclosed tags', fill('<meta ')],
    ['unclosed quotes', fill('<meta content="')],
    ['one quote never closed', `<meta content="${fill('<meta ')}`],
    ['runs of spaces', `<meta a${fill(' ')}`],
    ['attributes without end', `<meta ${fill('a=b ')}`],
    ['unclosed comments', fill('<!--<meta ')],
    ['unclosed scripts', fill('<script>')],
    ['angle brackets', fill('<')],
    ['a huge description', `<meta name="description" content="${fill('&amp; <')}">`],
    ['numbers past the last character', '<meta name="description" content="&#99999999;&#x110000;">'],
  ])('is read in linear time: %s', (_, html) => {
    const started = Date.now();
    pageMeta(html, new URL('https://example.com/'), undefined);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  const meta = (html: string) => pageMeta(html, new URL('https://www.example.com/a/b?q=1#c'), undefined);
  const real = '<meta name="description" content="real">';

  it.each([
    ["inside another tag's attribute", `<div data-x="<meta name='description' content='from attr'>">${real}`],
    ['inside the title', `<title>The <meta name="description" content="from title"> tag</title>${real}`],
    ['after a title that mentions a script', `<title>The <script> tag</title>${real}`],
    ['after an empty comment', `<!-->${real}`],
    ['with an empty property beside its name', '<meta property="" name="description" content="real">'],
  ])('reads the description %s', (_, html) => {
    expect(meta(html).description).toBe('real');
  });

  it('falls back to the host and path when the title is only direction marks', () => {
    const marks = pageMeta('', new URL('https://www.example.com/a/b?q=1#c'), '\u202e&#x200f;');
    expect(marks.title).toBe('www.example.com/a/b');
  });

  it('ignores tags inside comments and scripts, and dates that are not on the calendar', () => {
    const html = [
      '<!-- <meta name="description" content="no"> -->',
      "<script>\"<meta name='description' content='no'>\"</script>",
      '<meta property="article:published_time" content="2026-02-30">',
      '<time datetime="yesterday"></time><time datetime="2026-02-28"></time>',
    ].join('');
    expect(pageMeta(html, new URL('https://example.com/'), undefined)).toEqual({
      url: 'https://example.com/',
      site: 'example.com',
      title: 'example.com/',
      published: '2026-02-28',
    });
  });
});

describe('the title as written', () => {
  /** The pattern fetch_url used before, which the loop must agree with. It is quadratic, so only small inputs here. */
  const old = (html: string) => html.match(/<title[^>]*>([^<]*)<\/title>/i)?.[1];

  it('is what the old pattern found, on random inputs', () => {
    const pieces = ['<title', '<TiTlE', '</title>', '</TITLE>', '>', '<', '</title', 'a="1<2"', ' ', 'x', '\n', '/'];
    let seed = 7;
    const next = (n: number) => {
      seed = (seed * 48271) % 2147483647;
      return seed % n;
    };
    let found = 0;
    for (let i = 0; i < 20_000; i++) {
      const html = Array.from({ length: next(12) }, () => pieces[next(pieces.length)]).join('');
      expect([html, writtenTitle(html)]).toEqual([html, old(html)]);
      if (old(html) !== undefined) found++;
    }
    expect(found).toBeGreaterThan(500);
  });

  it('keeps a title whose tag holds a bracket', () => {
    expect(writtenTitle('<title data-a="1<2">T</title>')).toBe('T');
  });

  it.each(['<title ', '<title>', '<title></x ', '>'])('is found in linear time among repeats of %j', (piece) => {
    const started = Date.now();
    writtenTitle(piece.repeat(Math.ceil(3_000_000 / piece.length)));
    expect(Date.now() - started).toBeLessThan(2000);
  });
});
