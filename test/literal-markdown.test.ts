import { describe, expect, it } from 'vitest';
import { literalMarkdown } from '../src/util/literalmarkdown';
import { shownInTerminal, shownOnPage } from './markdown-words';

/** Pieces that mean something to Markdown, to quail's formulas or to a link, and plain words between them. */
const PIECES = [
  ...['a', 'b c', ' ', '  ', '     ', '\n', '\n\n', '\t', 'é', '1', '.', ',', ':', '"', "'", '!', '{', '}'],
  ...['*', '**', '_', '__', '`', '``', '```', '~', '~~', '~~~', '\\', '|', '#', '## ', '>', '-', '- ', '+ ', '='],
  ...['---', '===', ':--', '1. ', '2) ', '[ ] ', '[x] ', '[', ']', '(', ')', '[x](y)', '![x](y)', '[x]: y', '[^1]'],
  ...['$', '$$', '$x$', '\\(', '\\)', '\\[', '\\]', '<', '>', '<b>', '</b>', '<a href="x">', '<!--', '-->', '<?'],
  ...['&', ';', '&amp;', '&lt;', '&#39;', '&copy', '@', '://', 'www.', 'www.x.test', 'ftp://x.test', 'https://'],
  ...['https://x.test/a_b*c', 'HTTP://x.test', 'https://x.test/a(b)', 'https://x.test?a=1&amp;b=$2$', 'a_b@x.test'],
];

/** The same numbers on every run (the mulberry32 generator), so a failure can be run again. */
function numbers(seed: number) {
  let state = seed;
  return (below: number) => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) % below;
  };
}

describe('literalMarkdown', () => {
  it('shows any text as it was written, in the terminal and on the page, and leaves what is around it alone', () => {
    const next = numbers(532);
    const text = () => Array.from({ length: 1 + next(7) }, () => PIECES[next(PIECES.length)]).join('');
    for (let i = 0; i < 3000; i++) {
      const [one, two] = [text(), text()];
      const list = `**Fact**\n- ${literalMarkdown(one)} \`#1\` _auto (on ${literalMarkdown(two)})_\n- ${literalMarkdown(two)} \`#2\``;
      const flat = (s: string) => s.replace(/\s+/g, ' ').trim();
      const words = (bullet: string) =>
        flat(`Fact ${bullet} ${one.trim()} #1 auto (on ${two.trim()}) ${bullet} ${two.trim()} #2`);
      const from = JSON.stringify([one, two]);
      expect(shownInTerminal(list), from).toBe(words('•'));
      expect(shownOnPage(list), from).toBe(words(''));
    }
  });

  it('leaves ordinary words as they are, so the Markdown reads well too', () => {
    const plain = "Ana's well-known café (v1.5) opens at 9:30; it is 50% off, R&D says. [Maybe!]".replace(']', '');
    expect(literalMarkdown(plain)).toBe(plain);
  });

  it.each([
    ['See https://x.test/a_b.', 'https://x.test/a_b'],
    ['(https://x.test/a)', 'https://x.test/a'],
    ['https://x.test/wiki/A_(b), too', 'https://x.test/wiki/A_(b)'],
    ['[docs](https://x.test/a)', 'https://x.test/a'],
    ['`https://x.test/a`', 'https://x.test/a'],
    ['Mail a_b@x.test!', 'a_b@x.test'],
  ])('links the address in %s, without the punctuation around it', (text, address) => {
    const href = address.includes('@') ? `mailto:${address}` : address;
    const shown = shownOnPage(literalMarkdown(text), { links: true });
    expect(shown).toBe(text.replace(address, `<a:${href}>${address}</a>`));
  });

  it('takes a terminal escape out before it escapes anything, so none can hide behind a backslash', () => {
    for (const hidden of ['\x1b]52;c;aGk=\x07', '\x9d8;;https://x.test\x9c', '\x1b_x\x1b\\'])
      expect(literalMarkdown(`a ${hidden} b`)).not.toMatch(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/);
  });
});
