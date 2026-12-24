import { stripVTControlCharacters } from 'node:util';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { markdownToHtml } from '../src/interaction/share';
import { renderMarkdown, splitStable } from '../src/ui/markdown';
import type { Cut } from '../web/src/arrive';
import { Markdown } from '../web/src/markdown';

/*
 * One answer, three renderers: the terminal's, the page's and the share export's. Each reads marked's tokens for
 * itself, so what a model writes besides plain Markdown (an entity, a <br>, a link definition) is held here to read
 * the same on all three.
 */

const page = (text: string, cuts?: Cut[]) => renderToStaticMarkup(createElement(Markdown, { text, cuts }));

/** React's and the export's own escapes. */
const ESCAPED: Record<string, string> = { lt: '<', gt: '>', quot: '"', '#39': "'", '#x27': "'", amp: '&' };

/** What a browser shows of static markup: a line break as a new line, the tags dropped, one layer of escapes undone. */
const shown = (markup: string) =>
  markup
    .replace(/<br\/?>/g, '\n')
    .replace(/<[^>]*>/g, '')
    .replace(/&(lt|gt|quot|#39|#x27|amp);/g, (_, name) => ESCAPED[name])
    .trim();

const SURFACES: [string, (text: string) => string][] = [
  ['the page', (text) => shown(page(text))],
  ['the terminal', (text) => stripVTControlCharacters(renderMarkdown(text, 80)).trim()],
  ['a shared page', (text) => shown(markdownToHtml(text))],
];

describe.each(SURFACES)('an answer on %s', (_, read) => {
  it.each([
    ['R&amp;D', 'R&D'],
    ['List&lt;String&gt;', 'List<String>'],
    ['It&#39;s &quot;here&quot;&nbsp;now', 'It\'s "here" now'],
    ['- a list&#39;s item', "a list's item"],
  ])('reads the entities in %s', (text, expected) => {
    expect(read(text).replace(/^• /, '')).toBe(expected);
  });

  it('decodes an entity once, so one written about stays as written', () => {
    expect(read('Write &amp;lt; for it')).toBe('Write &lt; for it');
  });

  it('leaves inline code and raw HTML as they were written', () => {
    expect(read('Type `&lt;br&gt;` or <b>bold</b>')).toBe('Type &lt;br&gt; or <b>bold</b>');
    expect(read('&lt;script&gt;alert(1)&lt;/script&gt;')).toBe('<script>alert(1)</script>');
  });

  it('breaks the line at a bare <br>, and shows one that carries anything else', () => {
    expect(read('one<br>two<BR/>three<br />four')).toBe('one\ntwo\nthree\nfour');
    expect(read('one<br onclick="x()">two')).toBe('one<br onclick="x()">two');
    expect(read('above\n\n<br>\n\nbelow').replace(/\s+/g, ' ')).toBe('above below');
  });

  it('follows a link definition and leaves it out', () => {
    const text = read('See [the docs][d].\n\n[d]: https://example.com/docs');
    expect(text).toMatch(/^See the docs/);
    expect(text).not.toContain('[d]');
  });
});

describe('a link whose address holds an entity', () => {
  it('goes where the address says on the page and in a shared page', () => {
    // React and the export escape the attribute once, which the browser undoes: the address itself holds a bare &.
    const href = 'href="https://example.com/?a=1&amp;b=2"';
    expect(page('[x](https://example.com/?a=1&amp;b=2)')).toContain(href);
    expect(markdownToHtml('[x](https://example.com/?a=1&amp;b=2)')).toContain(href);
  });

  it('is named so in the terminal', () => {
    expect(stripVTControlCharacters(renderMarkdown('[x](https://example.com/?a=1&amp;b=2)', 80))).toContain(
      '(https://example.com/?a=1&b=2)',
    );
  });
});

describe('a table cell with a line break', () => {
  const TABLE = '| Step | Do |\n|---|---|\n| 1 | Open Settings<br>Choose Memory |';

  it('takes two lines in the terminal, in a column as wide as the longer one', () => {
    expect(stripVTControlCharacters(renderMarkdown(TABLE, 80)).split('\n').slice(3)).toEqual([
      '│ 1    │ Open Settings │',
      '│      │ Choose Memory │',
      '╰──────┴───────────────╯',
    ]);
  });

  it('takes two lines on the page', () => {
    expect(page(TABLE)).toContain('<td>Open Settings<br/>Choose Memory</td>');
  });
});

describe('a column aligned by its rule', () => {
  it('is marked right or centred on the page, header and cells, and otherwise left to the page', () => {
    const out = page('| a | b | c | d |\n|---|--:|:-:|:--|\n| 1 | 2 | 3 | 4 |');
    expect(out).toContain('<th>a</th><th data-align="right">b</th><th data-align="center">c</th><th>d</th>');
    expect(out).toContain('<td>1</td><td data-align="right">2</td><td data-align="center">3</td><td>4</td>');
  });
});

describe('an answer that streams in with entities and line breaks', () => {
  it('fades in the words that arrived, counted as the page shows them', () => {
    const before = 'R&amp;D<br>is &lt;here&gt;';
    const at = shown(page(before)).replace('\n', '').length;
    const out = page(`${before} now`, [{ at, t: Date.now() }]);
    expect(out).toMatch(/is &lt;here&gt;<span class="arrive"[^>]*> now<\/span>/);
  });
});

describe.each(SURFACES)('a link definition no link uses, on %s', (_, read) => {
  it('is shown as written, since its address is nowhere else', () => {
    const list = read('Sources:\n\n[1]: https://example.com/one\n[2]: https://example.com/two "Two"');
    expect(list).toContain('[1]: https://example.com/one');
    expect(list).toContain('[2]: https://example.com/two "Two"');
    expect(read('[d]: https://example.com/docs')).toBe('[d]: https://example.com/docs');
  });

  it('is told apart from one that a link uses, wherever that link is', () => {
    const uses = [
      'See [the docs][d].',
      '- a list: [the docs][d]',
      '| a |\n|---|\n| [the docs][d] |',
      '> [the docs][d]',
    ];
    for (const use of uses) {
      const text = read(`${use}\n\n[d]: https://example.com/docs\n[e]: https://example.com/more`);
      expect(text, use).not.toContain('[d]');
      expect(text, use).toContain('[e]: https://example.com/more');
    }
  });

  it('is not taken for used by an inline link that only names it in code', () => {
    expect(read('Write `[the docs][d]`.\n\n[d]: https://example.com/docs')).toContain('[d]: https://example.com/docs');
  });

  it('is not taken for used by a link that has the address itself', () => {
    const source = '[1]: https://example.com/one';
    expect(read(`See [a](https://example.com/one).\n\nMore.\n\n${source}`)).toContain(source);
    expect(read(`See https://example.com/one now.\n\n${source}`)).toContain(source);
  });

  it('is shown when only an image uses it, which is drawn as its words', () => {
    const text = read('![the bird][pic]\n\n[pic]: https://example.com/quail.png');
    expect(text).toContain('the bird');
    expect(text).toContain('[pic]: https://example.com/quail.png');
  });
});

describe.each(SURFACES)('a list of sources written as link definitions, on %s', (_, read) => {
  const SOURCES = '[1]: https://example.com/one\n[2]: https://example.com/two';

  it.each(['Sources:', '**Sources:**', '**Sources**:', '**Sources**', '来源：', '## Sources', 'Sources\n-------'])(
    'is shown under %j, used or not',
    (title) => {
      const text = read(`Quail is small [1].\n\n${title}\n\n${SOURCES}`);
      for (const line of SOURCES.split('\n')) expect(text).toContain(line);
    },
  );

  it('is not begun by a paragraph that ends in anything else', () => {
    const text = read(`Quail is small [1].\n\nIt nests on the ground.\n\n${SOURCES}`);
    expect(text).not.toContain('[1]: ');
    expect(text).toContain('[2]: https://example.com/two');
  });

  it('keeps its lines as bullets and in a quote, also when they are used', () => {
    const bullets = read(`Quail is small [1].\n\nThat is it.\n\n${SOURCES.replace(/^/gm, '- ')}`);
    for (const line of SOURCES.split('\n')) expect(bullets).toContain(line);
    expect(read('Small [1].\n\n> [1]: https://example.com/one')).toContain('[1]: https://example.com/one');
  });
});

describe('an answer with its link definitions at the end, as it streams in', () => {
  const ANSWER =
    'See [the docs][d] first.\n\nThen [the guide][g].\n\n[d]: https://example.com/docs\n[g]: https://example.com/guide';

  /** The terminal's scrollback for an answer that comes `size` characters at a time: whole blocks, as they are done. */
  const printed = (answer: string, size: number) => {
    const blocks: string[] = [];
    let waiting = '';
    for (let at = 0; at < answer.length; at += size) {
      waiting += answer.slice(at, at + size);
      const [stable, rest] = splitStable(waiting);
      if (stable) blocks.push(renderMarkdown(stable, 80));
      waiting = stable ? rest : waiting;
    }
    blocks.push(renderMarkdown(waiting.trim(), 80));
    return stripVTControlCharacters(blocks.join('\n\n'));
  };

  it.each([1, 7, 40, 1000])('keeps every address in the terminal, %i characters at a time', (size) => {
    const text = printed(ANSWER, size);
    for (const word of ['the docs', 'the guide', 'https://example.com/docs', 'https://example.com/guide'])
      expect(text, word).toContain(word);
  });

  it.each([7, 40, 1000])('keeps one that comes after its link is printed, %i characters at a time', (size) => {
    // Printed for good once the answer has gone on for 100 lines (DEFINITION_WAIT), before its definition came.
    const long = ANSWER.replace('\n\nThen', `${'\n\nMore about it.'.repeat(80)}\n\nThen`);
    const text = printed(long, size);
    expect(text).toContain('See [the docs][d] first.');
    expect(text).toContain('[d]: https://example.com/docs');
  });

  it('ends on the page as links, with no definition left', () => {
    const cuts = [{ at: 5, t: Date.now() }];
    expect(shown(page(ANSWER, cuts))).toBe('See the docs first.Then the guide.');
    expect(page(ANSWER, cuts)).toContain('href="https://example.com/guide"');
  });
});
