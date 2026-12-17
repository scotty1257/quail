import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { Block } from '../src/interaction/blocks';
import type { Source } from '../src/interaction/citations';
import type { Cut } from '../web/src/arrive';
import { Markdown } from '../web/src/markdown';
import { type AnswerRow, transcriptRows } from '../web/src/rows';

/*
 * Citations in the web and desktop client: an answer's [n] become links to the sources of the search before it.
 */

const SOURCES: Source[] = [
  { title: 'Quail facts', url: 'https://birds.example/quail' },
  { title: 'Eggs', url: 'https://eggs.example/a' },
  { title: '', url: 'https://c.example/' },
];

const md = (text: string, sources?: readonly Source[], cuts?: Cut[]) =>
  renderToStaticMarkup(createElement(Markdown, { text, sources, cuts }));

/** The text a browser's textContent would read from static markup. */
const textOf = (html: string) =>
  html
    .replace(/<[^>]*>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'")
    .replace(/&amp;/g, '&');

const citeLinks = (html: string) => [...html.matchAll(/<a class="cite"[^>]*>([^<]*)<\/a>/g)].map((m) => m[0]);

describe('citations in an answer', () => {
  it('links each number to its source, opening in a new window like the page’s other links', () => {
    const out = md('Quail are small [1].', SOURCES);
    expect(out).toContain(
      '[<a class="cite" href="https://birds.example/quail" target="_blank" rel="noreferrer noopener" title="Quail facts (birds.example)">1</a>]',
    );
  });

  it('keeps a group as written, each number its own link', () => {
    const out = md('See [1, 3] and [1][2] and [1-2].', SOURCES);
    expect(textOf(out)).toBe('See [1, 3] and [1][2] and [1-2].');
    expect(citeLinks(out)).toHaveLength(6);
    expect(out).toContain('title="c.example">3</a>]');
  });

  it('draws nothing as a link without sources, or for a number with no source', () => {
    expect(md('Quail [1].')).not.toContain('class="cite"');
    expect(md('Quail [1].', [])).not.toContain('class="cite"');
    expect(md('Quail [4] and [1, 4].', SOURCES)).not.toContain('class="cite"');
  });

  it('leaves code, existing links and math alone', () => {
    const out = md(
      [
        'Index `a[1]` here.',
        '',
        '```js',
        'x = a[1];',
        '```',
        '',
        'A [link [1]](https://x.example).',
        '',
        '$a[1]$',
      ].join('\n'),
      SOURCES,
    );
    expect(out).not.toContain('class="cite"');
  });

  it('links citations in lists, tables, headings and emphasis', () => {
    const out = md(
      ['# Title [1]', '', '- item [2]', '', '| a |', '|---|', '| b [3] |', '', '**bold [1]**'].join('\n'),
      SOURCES,
    );
    expect(citeLinks(out)).toHaveLength(4);
  });

  it('reads the same text with links as without, so the streaming offsets stay exact', () => {
    const text = 'First [1]. Then **[2]** and `[3]`, [1, 3] and [1-3].\n\n- a [2]\n\nEnd.';
    expect(textOf(md(text, SOURCES))).toBe(textOf(md(text)));
    const cuts = Array.from({ length: Math.ceil(text.length / 3) }, (_, i) => ({ at: i * 3, t: Date.now() }));
    expect(textOf(md(text, SOURCES, cuts))).toBe(textOf(md(text)));
    expect(md(text, SOURCES, cuts)).toContain('class="cite"');
  });

  it('never links a source whose address is not a web address', () => {
    const out = md('Bad [1].', [{ title: 'x', url: 'javascript:alert(1)' }]);
    expect(out).not.toMatch(/href="javascript/i);
    expect(textOf(out)).toBe('Bad [1].');
  });
});

describe('the rows of a transcript', () => {
  const t = 't1';
  const blocks = [
    { id: 'u', kind: 'user', turnId: t, text: 'quail?' },
    { id: 's', kind: 'tool', turnId: t, callId: 'c', name: 'web_search', label: 'q', state: 'done', sources: SOURCES },
    { id: 'a', kind: 'assistant', turnId: t, text: 'Small [1].', streaming: false, toolCalls: [] },
    { id: 'u2', kind: 'user', turnId: 't2', text: 'more?' },
    { id: 'a2', kind: 'assistant', turnId: 't2', text: 'No [1].', streaming: false, toolCalls: [] },
  ] as Block[];
  const answers = (mode: string) =>
    transcriptRows({ blocks, mode, live: false }).flatMap((r) =>
      r.kind === 'assistant' ? [r] : r.kind === 'activity' ? [] : [],
    ) as AnswerRow[];

  it('give an answer the sources of the search before it in its turn, and no other answer', () => {
    for (const mode of ['chat', 'code']) {
      const rows = answers(mode);
      expect(rows.map((r) => r.id)).toEqual(['a', 'a2']);
      expect(rows[0].sources).toEqual(SOURCES);
      expect(rows[1].sources).toBeUndefined();
    }
  });
});
