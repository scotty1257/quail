import { stripVTControlCharacters } from 'node:util';
import type { Links } from 'marked';
import { beforeAll, describe, expect, it, vi } from 'vitest';

// Colours on, so the comparison covers the escape codes too.
vi.stubEnv('FORCE_COLOR', '1');
let md: typeof import('../src/ui/markdown');
beforeAll(async () => {
  md = await import('../src/ui/markdown');
});

const WIDTH = 76;

const SAMPLES: Record<string, string> = {
  'steps with code, 4 spaces in':
    '1. Install it:\n\n    ```bash\n    npm install\n    ```\n\n2. Run it:\n\n    ```bash\n    npm start\n    ```\n',
  'steps with code, 3 spaces in':
    '1. Install it:\n\n   ```bash\n   npm install\n   ```\n\n2. Run it:\n\n   ```bash\n   npm start\n   ```\n',
  'steps with code right after': '1. Install it:\n   ```bash\n   npm install\n\n   npm run build\n   ```\n2. Run it\n',
  'inner bullets after blank lines': '- First\n\n  - inner a\n\n  - inner b\n\n- Second\n',
  'inner bullets, 4 spaces in': '- First\n\n    - inner a\n\n    - inner b\n\n- Second\n',
  'paragraphs in items': '1. First\n\n   More about first.\n\n2. Second\n\n   More about second.\n',
  'quote with a blank line': '> A quote\n>\n> goes on\n\nThen text.\n',
  'links defined at the end':
    'See [the docs][d] and [another][e].\n\nMore text here.\n\n[d]: https://example.com/docs\n[e]: https://example.com/other\n',
  'sources under their title, used after them':
    'Two sources.\n\nSources:\n\n[1]: https://example.com/1\n[2]: https://example.com/2\n\nSee [one][1].\n',
  'sources under a heading': 'See [1].\n\n## Sources\n\n[1]: https://example.com/1\n[2]: https://example.com/2\n',
  'sources with the address on the next line, used after them':
    'Two sources.\n\nSources:\n\n[1]:\nhttps://example.com/1\n\nSee [one][1].\n',
  'sources under a bold title, used after them':
    'Two sources.\n\n**Sources**\n\n[1]: https://example.com/1\n\nSee [one][1].\n',
  'sources with a blank line between them, the last with its address on the next line':
    'Sources:\n\n[1]: https://example.com/1\n\n[2]:\nhttps://example.com/2\n\nSee [one][1] and [two][2].\n',
  'a source with its title on two lines, whose number a part before has':
    'See [1].\n\n[1]: https://example.com/1\n\nMore.\n\nSources:\n\n[1]: https://example.com/1 "One\ntwo"\n\nEnd.\n',
  'a definition before its link': 'One.\n\n[1]: https://example.com/1\n\nTwo.\n\nSee [one][1].\n\nMore.\n',
  'an address defined twice':
    'See [one][1].\n\n[1]: https://example.com/1\n\nMore.\n\n[1]: https://example.com/1\n\nEnd.\n',
  'a new number for an address that a part before has':
    'It is small [1].\n\n[1]: https://example.com/1\n\nSee [the same page][2].\n\n[2]: https://example.com/1\n\nEnd.\n',
  'two numbers for one address':
    'It is small [1] and fast [2].\n\n[1]: https://example.com/1\n\n[2]: https://example.com/1\n\nEnd.\n',
  'a picture with its address after it': '![the bird][pic]\n\nMore.\n\n[pic]: https://example.com/quail.png\n\nEnd.\n',
  'sources as bullets, used after them': 'Sources:\n\n- [1]: https://example.com/1\n\nThat is [one][1].\n',
  'html details': '<details>\n<summary>More</summary>\n\nInside **bold**.\n\n</details>\n',
  'display math with a blank line': 'Text\n\n$$\na = b\n\n+ c\n$$\n\nAfter\n',
  'display math': 'Text\n\n$$\na = b + c\n$$\n\nAfter\n',
  'a fence in a longer fence': '````md\n```js\nx\n\ny\n```\n````\n\nAfter\n',
  'indented code': 'Text\n\n    code line 1\n\n    code line 2\n\nAfter\n',
  'a fence in a quote': '> ```js\n> a\n>\n> b\n> ```\n\nAfter\n',
  'more than nine items': `${Array.from({ length: 12 }, (_, i) => `${i + 1}. Item ${i + 1}`).join('\n\n')}\n`,
  'bold steps with bullets': '1. **One**\n   - a\n   - b\n\n2. **Two**\n   - c\n   - d\n',
  'a fence with a title': 'Text\n\n```python title="a.py"\nprint(1)\n\nprint(2)\n```\n\nAfter\n',
  'inline code in three backticks': 'Use ```code``` inline.\n\nNext para with `x`.\n\nThird.\n',
  'tasks with blank lines': '- [x] Done\n\n  More on it.\n\n- [ ] To do\n\n  - [x] Inner\n\nAfter\n',
  'bars in the math of a table':
    'Norms:\n\n| f | $|x|$ |\n|---|---|\n| $|x|$ | $P(A|B)$ |\n| $5 | $6 |\n\nAfter\n\n1. One\n\n   more $|x|$\n',
  'a line that starts with it': '```npm install``` installs it.\n\nThen run it.\n\n- a\n- b\n',
};

/** Pieces a random reply is made of: whole blocks, and halves that only mean something with what follows them. */
const FRAGMENTS = [
  ...Object.values(SAMPLES),
  '# Title\n',
  '## Part\nText right under it.\n',
  'A paragraph with `a[i]` and **bold**\nover two lines.\n',
  'Quails nest on the ground [1].\n',
  'See [Docs] or ![the bird][pic].\n',
  '[docs]: https://example.com/d "Docs"\n',
  '[1]: https://example.com/1\n',
  '[1]:\nhttps://example.com/1\n',
  '[2]: https://example.com/1\n',
  'See [two][2].\n',
  'Sources:\n',
  '**Sources**\n',
  '## Sources\n',
  '- [1]: https://example.com/1\n',
  '- [ ] to do\n- [x] done\n',
  '- a\n\n\n- b\n',
  '    indented\n',
  '  - two in\n',
  '10. ten\n',
  '2',
  '-',
  '---\n',
  '===\n',
  '```\n',
  '~~~\ncode\n\nmore\n~~~\n',
  '``` js\nopen\n\n',
  '| a | b |\n| --- | --- |\n| 1 | [x] |\n',
  '> - quoted item\n>\n>   goes on\n',
  '> lazy\ngoes on\n',
  '<!-- a\n\ncomment -->\n',
  '<pre>\n\nraw\n',
  '<a href="https://example.com/a">\n',
  'https://example.com/bare\n',
  '$$\nx = 1\n',
  '$$\n',
  '\\[\ny = 2\n\\]\n',
  '\ttabbed\n',
  '-\ttab item\n',
  'windows\r\n\r\nlines\r\n',
  'old\r\rlines\r\n',
  'a \x1b]0;title\n',
];

/** A generator of numbers below `n`, the same on every run (Mulberry32). */
function random(seed: number) {
  let state = seed;
  return (n: number) => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % n;
  };
}

/** A part of a reply, with the links that are defined in the parts before it. */
interface Part {
  text: string;
  links?: Links;
}

/** Parts drawn one under the other with a blank row between them, as the transcript does. */
const drawn = (parts: Part[], live?: InstanceType<typeof md.LiveHighlight>) =>
  parts
    .map(({ text, links }, i) => md.renderMarkdown(text, WIDTH, { links, ...(i === parts.length - 1 ? { live } : {}) }))
    .filter(Boolean)
    .join('\n\n');

/** Streams chunks as a turn does: what was committed after each one, and what was still live. */
function* stream(chunks: string[]) {
  const committed: Part[] = [];
  let live: Part = { text: '' };
  let soFar = '';
  for (const chunk of chunks) {
    soFar += chunk;
    const [stable, rest, links] = md.splitStable(live.text + chunk, live.links);
    if (stable) committed.push({ text: stable, links: live.links });
    live = { text: rest, links };
    yield { committed, live, soFar };
  }
}

/** Streams the chunks and checks after every one that what is on screen is what the whole text so far draws. */
function expectSameAsWhole(chunks: string[], name: string) {
  const kept = new md.LiveHighlight();
  for (const { committed, live, soFar } of stream(chunks))
    expect(drawn([...committed, live], kept), `${name}, after ${JSON.stringify(soFar)}`).toBe(drawn([{ text: soFar }]));
}

/** `text` in pieces of one to `longest` characters. */
function randomChunks(text: string, longest: number, rnd: (n: number) => number): string[] {
  const chunks: string[] = [];
  for (let at = 0; at < text.length; ) {
    const size = 1 + rnd(longest);
    chunks.push(text.slice(at, at + size));
    at += size;
  }
  return chunks;
}

describe('a streamed reply is drawn as the whole reply is', { timeout: 60_000 }, () => {
  it.each(Object.entries(SAMPLES))('%s', (name, text) => {
    expectSameAsWhole(text.split(/(?<=\s)/), name);
    expectSameAsWhole([...text], name);
  });

  it('wherever the samples are cut', () => {
    const rnd = random(448);
    for (const [name, text] of Object.entries(SAMPLES))
      for (let run = 0; run < 20; run++) expectSameAsWhole(randomChunks(text, 30, rnd), name);
  });

  it('for replies made of any blocks in any order', () => {
    const rnd = random(19);
    for (let run = 0; run < 400; run++) {
      let text = '';
      for (let n = 2 + rnd(6); n > 0; n--) text += FRAGMENTS[rnd(FRAGMENTS.length)] + ['', '\n', '\n\n'][rnd(3)];
      expectSameAsWhole(randomChunks(text, 40, rnd), `reply ${run}`);
    }
  });
});

describe('a long streamed reply', () => {
  const section = (i: number, words = '') =>
    [
      `## Step ${i}`,
      '',
      `What step ${i} does${words}, with \`a[${i}]\` in code.`,
      '',
      '1. Run it:',
      '',
      '   ```bash',
      `   npm run step-${i}`,
      '   ```',
      '',
      '2. Read what it says.',
      '',
      '| flag | meaning |',
      '| --- | --- |',
      '| `-v` | more output |',
      '',
    ].join('\n');

  /** The most lines that were ever live, and how many pieces were committed, over a 2,000-line reply. */
  const streamed = (words = '', top = '') => {
    const text = top + Array.from({ length: 125 }, (_, i) => section(i, words)).join('\n');
    let longest = 0;
    let pieces = 0;
    for (const { committed, live } of stream(text.match(/[\s\S]{1,16}/g) ?? [])) {
      pieces = committed.length;
      longest = Math.max(longest, live.text.split('\n').length);
    }
    return { longest, pieces };
  };
  const sectionLines = section(0).split('\n').length;

  it('is still committed in pieces', () => {
    const { longest, pieces } = streamed();
    expect(longest).toBeLessThanOrEqual(sectionLines);
    expect(pieces).toBeGreaterThan(125);
  });

  it('is committed in pieces after a link that is defined near its top', () => {
    const { longest, pieces } = streamed(' (see [docs])', 'See [docs].\n\n[docs]: https://example.com/docs\n\n');
    expect(longest).toBeLessThanOrEqual(sectionLines);
    expect(pieces).toBeGreaterThan(125);
  });

  it('waits for the definition of what may be a link, but not for ever', () => {
    const { longest, pieces } = streamed(' [1]');
    expect(longest).toBeLessThanOrEqual(100 + sectionLines);
    expect(pieces).toBeGreaterThan(50);
  });

  it('draws a block again only when it, or what it is drawn with, has changed', () => {
    const live = new md.LiveHighlight();
    const draw = (text: string, width = WIDTH) => md.renderMarkdown(text, width, { live, collapse: true, tail: true });
    const whole = (text: string, width = WIDTH) => md.renderMarkdown(text, width, { collapse: true, tail: true });
    const held = 'Quails nest on the ground, says [the guide][g], which is a long line that has to wrap somewhere.';
    for (const text of [held, `${held}\n\nMore`, `${held}\n\nMore\n\n[g]: https://example.com/g\n`])
      expect(draw(text)).toBe(whole(text));
    expect(draw(held, 40)).toBe(whole(held, 40));
    const sources = 'Sources:\n\n- [1]: https://example.com/1\n\n> [2]: https://example.com/2\n\nThat is ';
    for (const text of [sources, `${sources}[one][1]`, `${sources}[one][1] and [two][2]`])
      expect(draw(text)).toBe(whole(text));
  });

  it('draws only the item that changed of a list, however long the list is', () => {
    const items = Array.from({ length: 400 }, (_, i) => `- item ${i}\n  - with **more** in it\n`);
    const live = new md.LiveHighlight();
    const draw = (text: string) => md.renderMarkdown(text, WIDTH, { live });
    for (let n = 1; n <= items.length; n++) draw(items.slice(0, n).join(''));
    // The list itself, the new item and the one in it; drawing every item each time would be 160,000.
    expect(live.draws).toBeLessThanOrEqual(3 * items.length);
    draw(items.join(''));
    expect(draw(`${items.join('')}- last`)).toBe(md.renderMarkdown(`${items.join('')}- last`, WIDTH));
    expect(live.draws).toBeLessThanOrEqual(3 * items.length + 3);
  });

  it('keeps a list whole until something else follows it', () => {
    const items = Array.from({ length: 12 }, (_, i) => `${i + 1}. Item ${i + 1}`).join('\n\n');
    expect(md.splitStable(`Steps:\n\n${items}\n\n`).slice(0, 2)).toEqual(['Steps:', `${items}\n\n`]);
    const [stable, rest] = md.splitStable(`${items}\n\nThen rest.\n`);
    expect(stripVTControlCharacters(md.renderMarkdown(stable, WIDTH))).toMatch(/^ 1\. Item 1\n[\s\S]*\n12\. Item 12$/);
    expect(rest).toBe('Then rest.\n');
  });
});
