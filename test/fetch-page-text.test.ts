import { describe, expect, it } from 'vitest';
import type { Net } from '../src/tools/netguard';
import { pageTitle } from '../src/tools/pagemeta';
import { capNesting, pageText } from '../src/tools/pagetext';
import { fetchUrlTool, readUrl } from '../src/tools/web';
import { toolCtx } from './helpers';

/** A network that answers every request with one HTML page. */
const serving = (html: string): Net => ({
  resolve: async () => ['93.184.215.14'],
  request: async () => new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } }),
});

const read = (html: string) =>
  readUrl('https://news.example/page', new AbortController().signal, { net: serving(html) });

const links = (n: number, label: string) =>
  `<ul>${Array.from({ length: n }, (_, i) => `<li><a href="/c/${i}">${label} number ${i}</a></li>`).join('')}</ul>`;
const menu = `<div class="mega-menu">${links(900, 'Category')}</div>`;
const related = `<div class="related">${links(600, 'Related')}</div>`;
const paragraphs = (n: number, text = 'Members debated the plan for three hours before the vote.') =>
  `<p>${text}</p>`.repeat(n);
const headline = '<h1>Council approves budget</h1><p>By Ana Ruiz, <time>December 3, 2026</time></p>';
const page = (body: string, title = 'News') => `<html><head><title>${title}</title></head><body>${body}</body></html>`;

/** Every part of a page matched, so the whole body was read, and cutting its middle took the story out (#365). */
describe('fetch_url reads the part of a page that has its content', () => {
  it.each([
    ['an article with its headline in a header', `<article><header>${headline}</header>${paragraphs(60)}</article>`],
    ['a main part', `<main>${headline}${paragraphs(60)}</main>`],
    ['a part with the role of main', `<div role="main">${headline}${paragraphs(60)}</div>`],
    [
      'an article whose headline stands above it in the main part',
      `<main><header>${headline}</header><article>${paragraphs(60)}</article></main>`,
    ],
  ])('returns %s, without the menus around it', async (_, part) => {
    const { output, isError } = await read(page(`${menu}${part}${related}`));
    expect(isError).toBeFalsy();
    expect(output).toMatch(/council approves budget/i);
    expect(output).toContain('By Ana Ruiz, December 3, 2026');
    expect(output).not.toMatch(/Category number|Related number/);
  });

  it('returns an article and not what follows it in the main part, and says so', async () => {
    const { output } = await read(page(`<main><article>${headline}${paragraphs(60)}</article>${related}</main>`));
    expect(output).toMatch(/^# News\n\n\[Only the article of this page is shown\. About [\d,]+ characters around it/);
    expect(output).toContain('By Ana Ruiz');
    expect(output).not.toContain('Related number');
  });

  it('returns a page that fits whole, without a note', async () => {
    const { output } = await read(
      page(`<div>${links(9, 'Menu')}</div><article>${headline}${paragraphs(60)}</article><p>More below.</p>`),
    );
    expect(output).toContain('Menu number 3');
    expect(output).toContain('More below.');
    expect(output).not.toContain('[');
  });

  it('returns a very short article first, and then the links that may be what the page is for', async () => {
    const { output } = await read(page(`${menu}<article>${headline}<p>It passed.</p></article>${related}`));
    expect(output).toMatch(
      /^# News\n\nCOUNCIL APPROVES BUDGET\n\nBy Ana Ruiz.*\n\nIt passed\.\n\n\[The rest of the page:\]/,
    );
    expect(output).toContain('Category number 3');
    expect(output.length).toBeLessThan(12_500);
  });

  it('does not count links in a site header as its headline', async () => {
    const story = `<div>${paragraphs(60)}<p>It passed.</p></div>`;
    const { output } = await read(page(`<header><h1>Daily News</h1>${menu}</header>${story}`));
    expect(output).toContain('DAILY NEWS');
    expect(output).toContain('It passed.');
    expect(output).not.toContain('Category number');
  });

  it('returns every card of a page of small articles', async () => {
    const cards = Array.from({ length: 6 }, (_, i) => `<article><h2>Card ${i}</h2><p>Text of ${i}.</p></article>`);
    for (const body of [cards.join(''), `<main><h1>All cards</h1>${cards.join('')}</main>`]) {
      const { output } = await read(page(body));
      for (let i = 0; i < 6; i++) expect(output).toContain(`Text of ${i}.`);
    }
  });

  it('returns the body when the page has neither, without its menu and footer', async () => {
    const { output } = await read(
      page(`<nav>${links(9, 'Menu')}</nav><div>${headline}${paragraphs(5)}</div><footer>All rights reserved</footer>`),
    );
    expect(output).toContain('By Ana Ruiz');
    expect(output).not.toMatch(/Menu number|All rights reserved/);
  });

  it('returns the headline that stands above an article on a page without a main part', async () => {
    const { output } = await read(page(`${menu}<header>${headline}</header><article>${paragraphs(60)}</article>`));
    expect(output).toMatch(/council approves budget/i);
    expect(output).toContain('Members debated');
    expect(output).not.toContain('Category number');
  });

  it('returns an article with the headline first, however long the comments under it are', async () => {
    const comments = paragraphs(900, 'I was there, and it was a long evening.');
    const { output } = await read(page(`${menu}<article>${headline}${paragraphs(5)}</article><div>${comments}</div>`));
    expect(output).toMatch(/^# News\n\nCOUNCIL APPROVES BUDGET\n\nBy Ana Ruiz/);
    expect(output).toMatch(/\[The rest of the page:\][\s\S]*a long evening/);
  });

  it.each([
    ['beside it', (cards: string) => `<div>${headline}${paragraphs(20)}</div><div>${cards}</div>`],
    [
      'beside a story without paragraphs',
      (cards: string) =>
        `<h1>Budget</h1><div>By Ana Ruiz<br>${'Members debated. <br>'.repeat(90)}</div><div>${cards}</div>`,
    ],
    ['in an aside', (cards: string) => `<div>${headline}${paragraphs(20)}</div><aside>${cards}</aside>`],
    ['in the main part', (cards: string) => `<main>${headline}${paragraphs(20)}${cards}</main>`],
  ])('does not take teasers %s for the story', async (_, body) => {
    const cards = '<article><h3>Bridge reopens</h3><p>The bridge opens to cars again on Monday.</p></article>'.repeat(
      6,
    );
    const { output } = await read(page(body(cards)));
    expect(output).toContain('By Ana Ruiz');
    expect(output).toContain('Members debated');
  });

  it("leaves out a list in the story's header, such as the languages of a Wikipedia article", async () => {
    const { output } = await read(
      page(`<main><header><h1>Quail</h1>${links(240, 'Language')}</header>${paragraphs(5)}</main>`),
    );
    expect(output).toMatch(/^QUAIL$/m);
    expect(output).not.toContain('Language number');
  });

  it('reads the body when the main part is empty', async () => {
    const { output } = await read(page(`<main></main><div>${paragraphs(5)}</div>`));
    expect(output).toContain('Members debated');
  });
});

/** One page that is never closed froze quail for seconds, and the time grew with the square of its size (#495). */
describe('fetch_url on a broken page', () => {
  /** The least CPU time of three runs, in ms, so that a busy Mac doesn't count. */
  function cpuTime(run: () => void): number {
    const times = [1, 2, 3].map(() => {
      const start = process.cpuUsage();
      run();
      const { user, system } = process.cpuUsage(start);
      return (user + system) / 1000;
    });
    return Math.min(...times);
  }

  it.each([
    ['title tags without an end', '<title ', (html: string) => pageTitle(html)],
    ['elements that are never closed', '<div>', (html: string) => pageText(html, 12_000)],
    ['lists that are never closed', '<ul><li>', (html: string) => pageText(html, 12_000)],
    ['tables that are never closed', '<table><tr><td>', (html: string) => pageText(html, 12_000)],
  ])('takes time in step with its size: %s', (_, tag, run) => {
    const taking = (bytes: number) => {
      const html = `${tag.repeat(bytes / tag.length)}The end`;
      return cpuTime(() => run(html));
    };
    expect(taking(2 ** 20)).toBeLessThan(taking(2 ** 17) * 24 + 100);
  });

  it('reads the text of a page that nests deeper than a browser allows, and what follows it', () => {
    const deep = `${'<div>x '.repeat(3000)}${'</div>'.repeat(3000)}<p>After it</p>`;
    expect(pageText(deep, 20_000).text).toMatch(/^x[x\s]+After it$/);
    expect(pageText(`${'<b>'.repeat(100_000)}Still here`, 12_000).text).toBe('Still here');
  });

  it('takes away only tags that nest too deep', () => {
    const list = `<ul>${'<li>One > two'.repeat(900)}</ul><!-- <div> --><script>${'"<div>"'.repeat(900)}</script>`;
    const attributes = `<a title="${'<b>'.repeat(900)}">x</a>${'<br><img src=x><p>y'.repeat(900)}`;
    for (const html of [list, attributes]) expect(capNesting(html)).toBe(html);
    expect(capNesting(`${'<i>'.repeat(501)}deep</i></i>`)).toBe(`${'<i>'.repeat(500)} deep </i>`);
  });
});

describe("fetch_url's title", () => {
  it.each([
    ['Budget | Local News &amp; Weather', 'Budget | Local News & Weather'],
    ['Caf&eacute; &mdash; it&#8217;s\n  open', 'Café — it’s open'],
    ['Use of &lt;main&gt;', 'Use of <main>'],
    ['  ', 'https://news.example/page'],
  ])('%j reads as %j', async (title, shown) => {
    const { output, summary } = await read(page(paragraphs(5), title));
    expect(output.split('\n')[0]).toBe(`# ${shown}`);
    expect(summary).toContain(shown);
  });
});

describe('fetch_url and short pages', () => {
  it.each(['<p>Build 412: failed</p>', '<h1>It works!</h1>', 'ok'])('returns the plain page %s', async (body) => {
    const { output, isError } = await read(page(body));
    expect(isError).toBeFalsy();
    expect(output.toLowerCase()).toContain(body.replace(/<[^>]+>/g, '').toLowerCase());
  });

  it('says a page with nothing on it is empty, and blames JavaScript only when the page has scripts', async () => {
    const empty = await read(page('<div></div>'));
    expect(empty).toMatchObject({ isError: true, summary: 'no readable text' });
    expect(empty.output).toMatch(/has no readable text/);
    expect(empty.output).not.toContain('JavaScript');
    const shell = await read(page('<div id="root">Loading</div><script src="/a.js"></script>'));
    expect(shell).toMatchObject({ isError: true, summary: 'no readable text' });
    expect(shell.output).toContain('JavaScript');
  });
});

describe('fetch_url and an address without http:// or https://', () => {
  /** The addresses one call of the tool asks for, on a stubbed fetch. */
  async function asked(url: string): Promise<string[]> {
    const urls: string[] = [];
    const real = globalThis.fetch;
    globalThis.fetch = async (input) => {
      urls.push(String(input));
      return new Response(page(paragraphs(5)), { headers: { 'content-type': 'text/html' } });
    };
    try {
      await fetchUrlTool.run({ url }, toolCtx('/tmp') as never);
    } finally {
      globalThis.fetch = real;
    }
    return urls;
  }

  it.each([
    ['localhost:3000', 'http://localhost:3000/'],
    ['127.0.0.1:8000/status', 'http://127.0.0.1:8000/status'],
    ['[::1]:3000', 'http://[::1]:3000/'],
    ['app.localhost:3000', 'http://app.localhost:3000/'],
    ['192.168.1.20', 'http://192.168.1.20/'],
    ['https://localhost:3000', 'https://localhost:3000/'],
  ])('%s is read at %s', async (url, expected) => {
    expect(await asked(url)).toEqual([expected]);
  });
});
