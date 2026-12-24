import { describe, expect, it } from 'vitest';
import type { Net } from '../src/tools/netguard';
import { readUrl } from '../src/tools/web';

/** A network that answers every request with one HTML page. */
const serving = (html: string): Net => ({
  resolve: async () => ['93.184.215.14'],
  request: async () => new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } }),
});

const read = (html: string) =>
  readUrl('https://news.example/page', new AbortController().signal, { net: serving(html) });

const paragraphs = (n: number) => '<p>Members debated the plan for three hours before the vote.</p>'.repeat(n);
const times = (n: number, part: (i: number) => string) => Array.from({ length: n }, (_, i) => part(i)).join('');
const page = (body: string) => `<html><head><title>T</title></head><body>${body}</body></html>`;

/**
 * Pages whose text stands in many places, each with what must be in the answer. `n` is how many paragraphs or list
 * entries the long part has: with 30 the whole page fits, and with 900 a part has to be chosen (#365).
 */
const shapes = (n: number): [string, string, string[]][] => {
  const story = `<h1>Council approves budget</h1><p>By Ana Ruiz</p>${paragraphs(n)}<p>STORYEND</p>`;
  const teaser = '<article><h1>Bridge reopens</h1><p>teaser one</p></article>';
  return [
    [
      'a story and teaser articles with their own h1 in the main part',
      page(`<main><div>${story}</div><section>${teaser}<article><h1>Snow</h1><p>two</p></article></section></main>`),
      ['Ana Ruiz', 'STORYEND', 'teaser one'],
    ],
    [
      'a story in a div, then a teaser article with an h1',
      page(`<div>${story}</div><div class="related">${teaser}</div>`),
      ['Ana Ruiz', 'STORYEND', 'teaser one'],
    ],
    [
      'a teaser article with an h1, then a story in a div',
      page(`<div class="promo">${teaser}</div><div>${story}</div>`),
      ['Ana Ruiz', 'STORYEND', 'teaser one'],
    ],
    [
      'an article of only the headline and lead, with the rest after it',
      page(
        `<main><article><header><h1>Budget</h1></header><p>lead para</p></article><div>${paragraphs(n)}<p>STORYEND</p></div></main>`,
      ),
      ['STORYEND', 'lead para'],
    ],
    [
      'an article tag in a comment',
      page(`<!-- <article> --><main>${story}</main><div><article><p>teaser</p></article></div>`),
      ['Ana Ruiz', 'STORYEND'],
    ],
    [
      'an article with an h1 in an aside',
      page(`<aside><article><h1>Ad</h1></article></aside><main>${story}</main><article><p>teaser</p></article>`),
      ['Ana Ruiz', 'STORYEND'],
    ],
    [
      'opening hours in a list, and a news article',
      page(
        `<h1>Opening hours</h1><ul>${times(n, (i) => `<li>Room ${i} is open from 9 to 5</li>`)}</ul><article><h3>News</h3><p>We have moved to the new building.</p></article>`,
      ),
      ['Room 7 ', `Room ${n - 1} `, 'We have moved'],
    ],
    [
      'a list and a small article',
      page(
        `<h1>Ingredients</h1><ul>${times(n, (i) => `<li>Item ${i} of the list of parts</li>`)}</ul><article><p>Published by the parts office in June.</p></article>`,
      ),
      ['Item 7 ', `Item ${n - 1} `],
    ],
    [
      'links and a small article',
      page(
        `<h1>Downloads</h1>${times(n, (i) => `<p><a href="/${i}">Release ${i}.0 of the tool</a></p>`)}<article><p>Read the notes before you install.</p></article>`,
      ),
      ['Release 7.0', 'Read the notes'],
    ],
    [
      'a table and a small article',
      page(
        `<h1>Fares</h1><table>${times(n, (i) => `<tr><td>Zone ${i}</td><td>$${i}.50</td></tr>`)}</table><article><p>Fares changed in June.</p></article>`,
      ),
      ['Zone 7', '$7.50'],
    ],
    [
      'a main part of only a headline',
      page(`<main><h1>Search results</h1></main><div>${paragraphs(n)}<p>STORYEND</p></div>`),
      ['STORYEND', 'SEARCH RESULTS'],
    ],
    ['a main part that is a skip link', page(`<main id="main">Skip</main><div>${story}</div>`), ['STORYEND']],
    [
      'a main part that is a skip link, on a page with a script',
      page(`<main id="main">Skip</main><div>${story}</div><script>1</script>`),
      ['STORYEND'],
    ],
    [
      'key points in the header of the main part',
      page(`<main><header><h1>Budget</h1><ul><li>KEYPOINT taxes rise</li></ul></header>${paragraphs(n)}</main>`),
      ['KEYPOINT'],
    ],
    [
      'numbered key points in the header of an article',
      page(`<article><header><h1>Budget</h1><ol><li>KEYPOINT taxes rise</li></ol></header>${paragraphs(n)}</article>`),
      ['KEYPOINT'],
    ],
    [
      'the headline in the header of the site',
      page(`<header><h1>Budget</h1></header><main><article>${paragraphs(n)}<p>STORYEND</p></article></main>`),
      ['STORYEND', 'BUDGET'],
    ],
    [
      'only a list in the main part',
      page(`<main><ul>${times(n, (i) => `<li>Item ${i}.</li>`)}</ul></main>`),
      ['Item 0.', `Item ${n - 1}.`],
    ],
    [
      'an article for each post of a thread, with the h1 above',
      page(
        `<h1>Thread</h1>${times(n, (i) => `<article><header>user${i}</header><p>post ${i} body text</p></article>`)}`,
      ),
      ['THREAD', 'user3', `post ${n - 1} body`],
    ],
    [
      'a question in an article, and answers in divs',
      page(
        `<main><article><h1>Question</h1><p>How do I do it?</p></article><section><h2>Answers</h2>${paragraphs(n)}<p>ANSWER42</p></section></main>`,
      ),
      ['How do I', 'ANSWER42'],
    ],
    [
      'an h1 outside the part with the role of main',
      page(
        `<div id="header"><h1>How do I exit vim?</h1></div><div role="main"><p>I am stuck</p>${paragraphs(n)}<p>ANSWER42</p></div>`,
      ),
      ['EXIT VIM', 'ANSWER42'],
    ],
    [
      'comments as articles in the article',
      page(
        `<article>${story}<section>${times(5, (i) => `<article><p>comment ${i}</p></article>`)}</section></article>`,
      ),
      ['STORYEND', 'comment 4'],
    ],
    [
      'two main parts',
      page(`<main><p>first main</p>${paragraphs(4)}</main><main>${paragraphs(n)}<p>second main</p></main>`),
      ['first main', 'second main'],
    ],
    ['a nav that is never closed', page(`<nav><a href="/">Home</a><main>${story}</main>`), ['Ana Ruiz', 'STORYEND']],
    ['an article that is never closed', page(`<article>${story}<div class="related">x</div>`), ['STORYEND']],
    [
      'tags that are never closed, and closing tags without an opening one',
      `<title>T</title></div></article><h1>Budget<p>one<p>two<ul><li>a<li>b</ul><table><tr><td>c<td>d</table>${paragraphs(n)}<p>STORYEND`,
      ['ONE', 'STORYEND'],
    ],
    ['no body tag', `<title>T</title><h1>Hi</h1>${paragraphs(n)}<p>STORYEND</p>`, ['HI', 'STORYEND']],
    [
      'XHTML',
      `<?xml version="1.0"?><!DOCTYPE html><html xmlns="http://www.w3.org/1999/xhtml"><head><title>T</title></head><body>${paragraphs(n)}<p>STORYEND</p></body></html>`,
      ['STORYEND'],
    ],
    [
      'a caption, terms, code and a quotation in an article',
      page(
        `<article><h1>H</h1><figure><img alt="A" src="x"><figcaption>CAPTION</figcaption></figure><dl><dt>Term</dt><dd>DEFN</dd></dl><pre>CODE  x</pre><blockquote>QUOTE</blockquote>${paragraphs(n)}</article>`,
      ),
      ['CAPTION', 'DEFN', 'CODE  x', 'QUOTE'],
    ],
    [
      'a footer and an aside in an article',
      page(`<article>${story}<footer>Share</footer><aside>Related</aside></article>`),
      ['STORYEND'],
    ],
    [
      'a price in a button',
      page(`<main><h1>Shoe</h1><button>$49</button><p>Nice shoe</p>${paragraphs(n)}</main>`),
      ['Nice shoe'],
    ],
    [
      'details with a summary',
      page(`<article><h1>FAQ</h1><details><summary>Q1</summary><p>ANSWER1</p></details>${paragraphs(n)}</article>`),
      ['Q1', 'ANSWER1'],
    ],
    [
      'teaser cards that are longer than the story',
      page(
        `<div><h1>Budget</h1>${paragraphs(5)}<p>STORYEND</p></div>${times(Math.ceil(n / 5), () => `<article><h3>Card</h3>${paragraphs(3)}</article>`)}`,
      ),
      ['BUDGET', 'STORYEND'],
    ],
    [
      'teaser cards that are longer than a story without an h1',
      page(
        `<div class="story"><h2>Budget</h2>${paragraphs(12)}<p>STORYEND</p></div>${times(n, () => `<article><h3>Card</h3><p>${'teaser words here '.repeat(8)}</p></article>`)}`,
      ),
      ['BUDGET', 'STORYEND'],
    ],
    [
      'tags in capitals',
      `<HTML><TITLE>T</TITLE><BODY><MAIN><H1>Up</H1>${paragraphs(n)}<P>STORYEND</P></MAIN></BODY></HTML>`,
      ['STORYEND'],
    ],
    [
      'a frameset',
      '<html><frameset><frame src="a.html"><noframes><p>STORYEND no frames here</p></noframes></frameset></html>',
      ['STORYEND'],
    ],
    ['a noscript text', page(`<noscript>${paragraphs(n)}<p>STORYEND</p></noscript>`), ['STORYEND']],
    ['a template', page(`<template><p>TEMPLATE</p></template>${paragraphs(n)}<p>STORYEND</p>`), ['STORYEND']],
  ];
};

describe.each([30, 900])('fetch_url on a page with %i paragraphs or entries and', (n) => {
  it.each(shapes(n))('%s', async (_, html, wanted) => {
    const { output, isError } = await read(html);
    expect(isError).toBeFalsy();
    for (const text of wanted) expect(output).toContain(text);
    expect(output.length).toBeLessThan(12_500);
  });
});

it.each([
  ['a list', '<ul><li>Alpha</li><li>Beta</li></ul>', ['Alpha', 'Beta']],
  ['a list in the main part', '<main><ul><li>Alpha</li><li>Beta</li></ul></main>', ['Alpha', 'Beta']],
  ['a table', '<table><tr><th>Name</th></tr><tr><td>Ann</td><td>41</td></tr></table>', ['Ann', '41']],
])('fetch_url reads a page of only %s', async (_, body, wanted) => {
  const { output } = await read(page(body));
  for (const text of wanted) expect(output).toContain(text);
});

it.each([
  [12_000, 30],
  [3_500, 8],
])('fetch_url in %i characters returns the whole article before comments that are as long', async (maxChars, n) => {
  const long = (name: string) => times(n, (i) => `<p>${name} ${i}: ${'words of a sentence '.repeat(14)}</p>`);
  const html = page(`<article><h1>Budget</h1>${long('Part')}</article><section>${long('Comment')}</section>`);
  const { output } = await readUrl('https://news.example/page', new AbortController().signal, {
    net: serving(html),
    maxChars,
  });
  for (let i = 0; i < n; i++) expect(output).toContain(`Part ${i}: `);
  expect(output).toContain('Comment 0: ');
  expect(output.length).toBeLessThan(maxChars + 500);
});
