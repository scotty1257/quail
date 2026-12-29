import { Marked } from 'marked';
import { act, createElement, type ReactNode } from 'react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Source } from '../src/interaction/citations';
import { extractEditBlocks } from '../src/llm/toolparse';
import { MATH_SYNTAX } from '../src/util/mathsyntax';
import { type Cut, type CutState, nextCuts } from '../web/src/arrive';
import { type Lexed, lexStream } from '../web/src/lexstream';
import { type FakeNode, installFakeWindow } from './fake-dom';

/*
 * A streaming answer keeps its finished blocks from one draw to the next. Whatever it keeps, the page must show what
 * drawing the whole answer again would, after every few characters and once it has finished.
 */
const win = installFakeWindow();

/** Pieces of math the page has "typeset": their rendered length grows then, as KaTeX's does (mathLength). */
const typeset = vi.hoisted(() => new Set<string>());
vi.mock('../web/src/math', () => {
  const mathLength = (tex: string) => tex.length * (typeset.has(tex) ? 3 : 1);
  return {
    mathLength,
    // KaTeX writes into an element React leaves empty, and so does this.
    MathView: (p: { tex: string }) =>
      createElement('i', {
        title: p.tex,
        ref: (node: { textContent: string } | null) => {
          if (node) node.textContent = 'm'.repeat(mathLength(p.tex));
        },
      }),
  };
});
// These two show every property they are given, so a block kept with an old one is seen.
vi.mock('../web/src/views/CodeBlock', () => ({
  codeBlockText: (text: string, lang?: string) => `${lang || 'text'}${text}`,
  CodeBlock: (p: { text: string; lang?: string; rise?: boolean; chart?: string }) =>
    createElement('pre', { 'data-rise': String(p.rise), 'data-chart': p.chart }, `${p.lang || 'text'}${p.text}`),
}));
vi.mock('../web/src/views/CopyTable', () => ({
  CopyTable: (p: { words: () => object }) => createElement('hr', { title: JSON.stringify(p.words()) }),
}));
/** The prose looked through for citations: each run of words, every time it is drawn. */
const read = vi.hoisted(() => [] as string[]);
vi.mock('../src/interaction/citations', async (original) => {
  const real = await original<typeof import('../src/interaction/citations')>();
  return {
    ...real,
    findCitations: (text: string, count: number) => {
      read.push(text);
      return real.findCitations(text, count);
    },
  };
});

let createRoot: typeof import('react-dom/client').createRoot;
let Markdown: typeof import('../web/src/markdown').Markdown;
beforeAll(async () => {
  ({ createRoot } = await import('react-dom/client'));
  ({ Markdown } = await import('../web/src/markdown'));
});
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: 1_000_000 });
  typeset.clear();
  read.length = 0;
});
const unmounts: (() => void)[] = [];
afterEach(() => {
  for (const unmount of unmounts.splice(0)) unmount();
  vi.useRealTimers();
});
afterAll(() => vi.unstubAllGlobals());

const SOURCES: Source[] = [
  { title: 'Quail', url: 'https://quail.test/one' },
  { title: 'Covey', url: 'https://quail.test/two' },
];

/** What the page shows, as HTML. A fading piece keeps the age it was first drawn with, so its age is left out. */
function html(node: FakeNode): string {
  if (node.nodeName === '#text') return JSON.stringify(node.nodeValue);
  const attributes = [...node.attributes].filter(([name]) => name !== 'style').sort();
  const inside = node.childNodes.map(html).join('');
  return `<${node.localName}${attributes.map(([k, v]) => ` ${k}=${JSON.stringify(v)}`).join('')}>${inside}</>`;
}

/** A place on the page to draw in. */
function place() {
  const node = win.document.createElement('div');
  win.document.body.appendChild(node);
  const root = createRoot(node as unknown as Element);
  unmounts.push(() => act(() => root.unmount()));
  return { node, draw: (drawn: ReactNode) => act(() => root.render(drawn)) };
}

type Props = { text: string; cuts?: readonly Cut[]; sources?: readonly Source[] };

/** Two places: one where an answer streams, and one where every draw starts from nothing. */
function sideBySide() {
  const streamed = place();
  const fresh = place();
  let draws = 0;
  return {
    streamed: streamed.node,
    expectSame(props: Props) {
      streamed.draw(createElement(Markdown, props));
      fresh.draw(createElement(Markdown, { ...props, key: draws++ }));
      expect(html(streamed.node), JSON.stringify(props.text.slice(-80))).toBe(html(fresh.node));
    },
  };
}

/** Parts of answers, each of which something can change when more text comes, or that changes what is around it. */
const PARTS = [
  '# Heading [1]\n\n',
  'Some **bold** prose with `code`, a [link](https://quail.test/x) and a source [1, 2].\n\n',
  'A paragraph that becomes a heading\n===\n\n',
  '- one\n- two\n  - nested [1]\n    1. deeper\n\n',
  '- tight\n- until\n\n- a blank line comes\n\n  with a second paragraph\n\n',
  '1. first\n\n   ```sh\n   npm test\n   ```\n\n2. second\n\n',
  '- [ ] to do\n- [x] done\n\n',
  '> a quote\nthat goes on lazily\n>\n> - with a list\n\n',
  '| Name | Size |\n| --- | ---: |\n| a<br>b | 12 |\n| $x$ | [2] |\n\n',
  '```ts\nconst a = b[0]:\n\n\n[a]: not a link\n```\n\n',
  '```mermaid\nflowchart LR\n  a --> b\n```\n\n',
  '    indented code\n\n    and more of it\n\n',
  'Math $x^2$ and \\(y\\), then\n\n$$\n\\frac{a}{b}\n$$\n\n',
  '\\[ z \\]\n\nAnd $5 is a price.\n\n',
  '<div>\nraw <b>html</b>\n</div>\n\n<br>\n\n',
  '<!-- a remark\n\nover a blank line -->\n\n',
  'مرحبا بالعالم **نص** [1]\n\n- عنصر\n\n',
  'An emoji \u{1F468}\u200D\u{1F469}\u200D\u{1F467} and &lt;entities&gt;.\r\n\r\n',
  '---\n\n***\n\n',
];
/** What makes later or earlier text read differently. */
const FAR_REACHING = [
  'See [the docs][d] and [d].\n\n',
  '[d]: https://quail.test/docs\n\n',
  '[t]: https://quail.test/t\n"a title\n\nover a blank line"\n\n',
  '<a href="https://quail.test">\n\nhttps://quail.test/bare\n\n',
  'Open <a href="x"> here.\n\nThen https://quail.test/after and </a> www.quail.test.\n\n',
  '- a [d] in a list\n- [d]: https://quail.test/nested\n\n',
  '**Sources**\n\n[s]: https://quail.test/s\n\n',
  '```\nnever closed\n\n# so all of this is code\n\n',
];

/** The same numbers from 0 up to 1 at every run. */
function numbers(seed: number): () => number {
  let state = seed;
  return () => {
    state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;
    return state / 0x80000000;
  };
}

function answer(random: () => number, parts: readonly string[], length: number): string {
  return Array.from({ length }, () => parts[Math.floor(random() * parts.length)]).join('');
}

/** `text` as a stream brings it: a few characters more each time. */
function* prefixes(text: string, random: () => number): Generator<string> {
  for (let end = 0; end < text.length; ) {
    end = Math.min(text.length, end + 1 + Math.floor(random() * 14));
    yield text.slice(0, end);
  }
}

describe('an answer that streams', () => {
  const answers = [1, 2, 3, 4, 5, 6].map((seed) => {
    const random = numbers(seed);
    return { seed, random, text: answer(random, seed % 2 ? PARTS : [...PARTS, ...FAR_REACHING], 14) };
  });

  it.each(answers)('shows at every step what drawing it whole would (answer $seed)', ({ text, random }) => {
    const { expectSame } = sideBySide();
    for (const soFar of prefixes(text, random)) expectSame({ text: soFar, cuts: [], sources: SOURCES });
    expectSame({ text, sources: SOURCES });
  });

  it.each(answers)('shows it with words fading in too (answer $seed)', ({ text, random }) => {
    const { streamed, expectSame } = sideBySide();
    let state: CutState | undefined;
    let faded = 0;
    for (const soFar of prefixes(text, random)) {
      vi.advanceTimersByTime(20 + Math.floor(random() * 60));
      // KaTeX has typeset some of the math since, which moves everything after it.
      for (const math of streamed.findAll((n) => n.localName === 'i')) {
        const tex = math.getAttribute('title') ?? '';
        if (random() < 0.05) typeset.add(tex);
        math.textContent = 'm'.repeat(tex.length * (typeset.has(tex) ? 3 : 1));
      }
      state = nextCuts(state, { watch: 'w', text: soFar, drawn: streamed.textContent.length, fresh: true }, Date.now());
      expectSame({ text: soFar, cuts: state.cuts, sources: SOURCES });
      faded += streamed.findAll((n) => n.className === 'arrive').length;
    }
    expect(faded).toBeGreaterThan(0);
    expectSame({ text, sources: SOURCES });
  });

  it('shows new sources in its finished blocks', () => {
    const { expectSame, streamed } = sideBySide();
    const text = 'First [1].\n\nSecond [2].\n\nThird line.\nfourth';
    expectSame({ text, cuts: [] });
    expectSame({ text: `${text} a`, cuts: [], sources: SOURCES });
    expect(streamed.findAll((n) => n.className === 'cite')).toHaveLength(2);
    expectSame({ text: `${text} a b`, cuts: [], sources: SOURCES.slice(0, 1) });
  });

  it('lets the table at its end be copied once it has finished, with no more words', () => {
    const { expectSame, streamed } = sideBySide();
    const text = 'One.\n\n| a |\n|---|\n| b |\n';
    const copies = () => streamed.findAll((n) => n.localName === 'hr').length;
    expectSame({ text, cuts: [] });
    expectSame({ text, cuts: [] });
    expect(copies()).toBe(0);
    expectSame({ text });
    expect(copies()).toBe(1);
  });

  it('fades in part of a finished block when a cut falls in it', () => {
    const { expectSame, streamed } = sideBySide();
    const text = 'One and two.\n\nThree.\n\nFour\nfive';
    expectSame({ text, cuts: [] });
    expectSame({ text: `${text} six`, cuts: [{ at: 4, t: Date.now() }] });
    expect(streamed.findAll((n) => n.className === 'arrive').map((n) => n.textContent)[0]).toBe('and two.');
  });

  it('shows a text that is not the last one with more after it', () => {
    const { expectSame } = sideBySide();
    expectSame({ text: 'One.\n\nTwo.\n\nThree.\nfour', cuts: [] });
    expectSame({ text: 'One.\n\nOther.\n\nThree.\nfour', cuts: [] });
    expectSame({ text: 'One.', cuts: [] });
  });

  it('shows a finished answer that an edit block was taken out of', () => {
    const { expectSame } = sideBySide();
    const text = [
      'Two files:\n\n- src/a.ts\n\n<<<<<<< SEARCH\nold\n=======\nnew\n>>>>>>> REPLACE',
      '- src/b.ts has the same fault, which I will fix next.',
    ].join('\n');
    for (let end = 1; end <= text.length; end++) expectSame({ text: text.slice(0, end), cuts: [] });
    const { calls, rest } = extractEditBlocks(text);
    expect(calls).toHaveLength(1);
    expectSame({ text: rest });
  });
});

describe('what a few more words of an answer cost', () => {
  const FINISHED = 'Finished words.\n\n- a finished item\n\n| finished |\n|---|\n| cell |\n\n'.repeat(20);

  it('draws none of the finished blocks again', () => {
    const { draw, node } = place();
    let text = `${FINISHED}The last paragraph\nis still`;
    draw(createElement(Markdown, { text, cuts: [], sources: SOURCES }));
    const before = [...node.childNodes[0].childNodes];
    read.length = 0;
    for (const more of [' growing', ', word', ' by word']) {
      text += more;
      draw(createElement(Markdown, { text, cuts: [], sources: SOURCES }));
    }
    expect(read.length).toBeGreaterThan(0);
    expect(read.filter((words) => /finished/i.test(words))).toEqual([]);
    expect(node.childNodes[0].childNodes).toEqual(before);
  });

  it('draws a finished block while it fades, once more when it has faded, and then no more', () => {
    const { draw } = place();
    const text = 'Old words.\n\nNew words.\n\nThe last\nparagraph';
    const cuts = [{ at: 'Old words.'.length, t: Date.now() }];
    const reads = (more: string) => {
      read.length = 0;
      draw(createElement(Markdown, { text: text + more, cuts, sources: SOURCES }));
      return read.filter((words) => words.endsWith('words.'));
    };
    reads('');
    expect(reads(' a')).toEqual(['New words.']);
    vi.advanceTimersByTime(1000);
    expect(reads(' a b')).toEqual(['New words.']);
    expect(reads(' a b c')).toEqual([]);
  });

  it('reads only the last blocks again', () => {
    const { lexer, lengths } = counting();
    const last = lexStream(lexer, `${FINISHED}The last paragraph\nis still`);
    lengths.length = 0;
    lexStream(lexer, `${last.text} growing`, last);
    expect(lengths).toEqual(['The last paragraph\nis still growing'.length]);
  });
});

/** The client's marked, noting how much it is given. */
function counting() {
  const marked = new Marked({ gfm: true }, MATH_SYNTAX);
  const lengths: number[] = [];
  const lexer = {
    lexer: (text: string) => {
      lengths.push(text.length);
      return marked.lexer(text);
    },
    walkTokens: marked.walkTokens.bind(marked),
  } as Pick<Marked, 'lexer' | 'walkTokens'>;
  return { lexer, lengths };
}

describe('lexStream', () => {
  /** Streams `text` a character at a time, and returns the last result. */
  function stream(text: string): Lexed {
    const { lexer } = counting();
    let last: Lexed | undefined;
    for (let end = 1; end <= text.length; end++) {
      last = lexStream(lexer, text.slice(0, end), last);
      expect([...last.tokens], JSON.stringify(text.slice(0, end))).toEqual([...lexer.lexer(text.slice(0, end))]);
    }
    return last as Lexed;
  }

  it.each([
    ['a list that a number continues', 'Words.\n\n1. one\n\n2. two\n\n3. three\n\nEnd.\nend'],
    ['a list item with a second paragraph', '- one\n\n  more\n\n- two\n\nEnd.\nend'],
    ['a paragraph that becomes a heading', 'One.\n\nTwo\n---\n\nThree\nthree'],
    ['a table', 'One.\n\na | b\n--|--\n1 | 2\n\nEnd.\nend'],
    ['a fence with blank lines', '```\na\n\nb\n\n```\n\nEnd.\nend'],
    ['indented code with blank lines', 'One.\n\n    a\n\n    b\n\nEnd.\nend'],
    ['a comment over blank lines', '<!-- a\n\nb -->\n\nEnd.\nend'],
  ])('settles %s once a line stands after it', (_, text) => {
    expect(stream(text).settled.text).toBe(text.slice(0, text.search(/End\.|Three/)));
  });

  it('settles nothing before a definition whose title is still open', () => {
    const open = '[a]: https://quail.test "open\n\nOne [a].\n\nTwo.\n\nThree\nthree';
    expect(stream(open).settled.text).toBe('');
    expect(stream(`${open}"\n\nEnd.\nend`).settles).toBe(false);
  });

  const TITLE_OPEN = 'https://quail.test "open';
  it.each([
    ['a heading', `# b]: ${TITLE_OPEN}`],
    ['a quote', `> b]: ${TITLE_OPEN}`],
    ['a list', `- b]: ${TITLE_OPEN}`],
    ['the first line of a fence', `\`\`\`]: ${TITLE_OPEN}\n\`\`\``],
    ['the code in a fence', `\`\`\`\nb]: ${TITLE_OPEN}\n\`\`\``],
    ['a paragraph after an escaped line break', `\\\n\nb\nc]: ${TITLE_OPEN}`],
  ])('settles nothing before a definition whose label runs on into %s', (_, label) => {
    const open = `See [a].\n\n[a\n${label}\n\nmid\n\nText\nend`;
    expect(stream(open).settled.text).toBe('See [a].\n\n');
    expect(stream(`${open}"\n`).settles).toBe(false);
  });

  it('reads all of a text that goes on differently after the settled part', () => {
    const { lexer } = counting();
    const last = stream('1. a\n\nText\nend');
    expect(last.settled.text).toBe('1. a\n\n');
    const text = '1. a\n\n2. b\n';
    expect([...lexStream(lexer, text, last).tokens]).toEqual([...lexer.lexer(text)]);
  });

  it('settles past an <a> that is code', () => {
    const text = 'One `<a href="x">` here.\n\n- and `<a >`\n\nhttps://quail.test/c\n\nEnd.\nend';
    expect(stream(text).settled.text).toBe(text.slice(0, text.indexOf('End.')));
  });

  it('settles nothing from an <a> on in a quote, which marked may read twice', () => {
    const text = 'One.\n\n> - a `<a href="x">\nb`\n\nhttps://quail.test/c\n\nEnd.\nend';
    expect(stream(text).settled.text).toBe('One.\n\n');
  });

  it('settles nothing from an open <a> on, which keeps the addresses after it from being links', () => {
    const text = 'One.\n\nTwo <a href="x"> b\n\nhttps://quail.test/c\n\nEnd.\nend';
    expect(stream(text).settled.text).toBe('One.\n\n');
  });

  it('reads all of it when a definition comes, for the links before it', () => {
    const last = stream('See [a].\n\nTwo.\n\n[a]: https://quail.test\n');
    expect(last.settles).toBe(false);
    expect(last.tokens[0]).toMatchObject({ tokens: [{}, { type: 'link', href: 'https://quail.test' }, {}] });
  });
});
