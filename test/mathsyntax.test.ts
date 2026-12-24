import { Marked, type Token, type TokenizerExtension, type Tokens } from 'marked';
import { describe, expect, it } from 'vitest';
import { isMathToken, MATH_SYNTAX, type MathToken } from '../src/util/mathsyntax';

const lexer = new Marked({ gfm: true }, MATH_SYNTAX);

/** Every token of the tree, depth first, so a test can find math wherever marked put it. */
function walk(tokens: Token[]): Token[] {
  return tokens.flatMap((t) => {
    const children: Token[] = [];
    if ('tokens' in t && Array.isArray(t.tokens)) children.push(...t.tokens);
    if (t.type === 'list') for (const item of t.items) children.push(item);
    if (t.type === 'table') for (const cell of [...t.header, ...t.rows.flat()]) children.push(...cell.tokens);
    return [t, ...walk(children)];
  });
}

const math = (text: string): MathToken[] => walk(lexer.lexer(text)).filter(isMathToken);
const plain = (text: string) =>
  walk(lexer.lexer(text))
    .filter((t) => t.type === 'text' || t.type === 'escape')
    .filter((t) => !('tokens' in t && t.tokens))
    .map((t) => ('text' in t ? t.text : ''))
    .join('');

describe('math syntax', () => {
  it('finds inline math between single dollars and between \\( and \\)', () => {
    expect(math('Let $x^2 + 1$ be odd.')).toEqual([
      { type: 'math', raw: '$x^2 + 1$', text: 'x^2 + 1', display: false },
    ]);
    expect(math('Let \\(a_{ij}\\) be the entry.')).toEqual([
      { type: 'math', raw: '\\(a_{ij}\\)', text: 'a_{ij}', display: false },
    ]);
  });

  it('keeps the words around inline math as text', () => {
    expect(plain('Let $x$ be \\(y\\) here.')).toBe('Let  be  here.');
  });

  it('reads $$…$$ and \\[…\\] inside a paragraph as display math', () => {
    expect(math('so $$E = mc^2$$ holds')).toEqual([
      { type: 'math', raw: '$$E = mc^2$$', text: 'E = mc^2', display: true },
    ]);
    expect(math('so \\[ \\int f \\] holds')).toEqual([
      { type: 'math', raw: '\\[ \\int f \\]', text: '\\int f', display: true },
    ]);
  });

  it('reads $$ and \\[ blocks on their own lines, over several lines', () => {
    const tokens = lexer.lexer('Before:\n\n$$\na = b \\\\\nc = d\n$$\n\nAfter.');
    expect(tokens.map((t) => t.type)).toEqual(['paragraph', 'space', 'mathBlock', 'paragraph']);
    expect(tokens[2]).toMatchObject({ type: 'mathBlock', text: 'a = b \\\\\nc = d', display: true });
    const bracket = lexer.lexer('\\[\n\\sum_{i=1}^n i\n\\]');
    expect([...bracket]).toEqual([
      { type: 'mathBlock', raw: '\\[\n\\sum_{i=1}^n i\n\\]', text: '\\sum_{i=1}^n i', display: true },
    ]);
  });

  it('lets a display block interrupt a paragraph, and the paragraph after it carry on', () => {
    const tokens = lexer.lexer('The sum is\n$$\nx + y\n$$\nfor all x.');
    expect(tokens.map((t) => t.type)).toEqual(['paragraph', 'mathBlock', 'paragraph']);
    expect(tokens[1]).toMatchObject({ text: 'x + y' });
  });

  it('looks for a block only in the paragraph it would end', () => {
    // marked asks this at every paragraph, so a search to the end of the text grows with the square of a long one.
    const block = MATH_SYNTAX.extensions?.find((e) => e.name === 'mathBlock') as TokenizerExtension;
    const ask = (src: string) => block.start?.call({} as never, src);
    expect(ask('one\n$$\nx\n$$\n\ntwo')).toBe(4);
    expect(ask('one\n\ntwo\n$$\nx\n$$')).toBeUndefined();
    expect(ask('one\n \t\ntwo\n\\[\nx\n\\]')).toBeUndefined();
  });

  it('a $$ block on one line is a display block', () => {
    expect([...lexer.lexer('$$ a^2 + b^2 = c^2 $$')]).toEqual([
      { type: 'mathBlock', raw: '$$ a^2 + b^2 = c^2 $$', text: 'a^2 + b^2 = c^2', display: true },
    ]);
  });

  it('leaves prices alone', () => {
    for (const text of [
      'It costs $5 and $10.',
      'Between $5 and $10, or $20.',
      'From $3.50 to $4.',
      'Pay $ 5 and $ 6.',
      'Costs $$ are high.',
    ]) {
      expect(math(text), text).toEqual([]);
      expect(plain(text), text).toBe(text);
    }
  });

  it('a closing dollar may not follow a space or come before a digit', () => {
    expect(math('a $x $ b')).toEqual([]);
    expect(math('$x$5 and $y$')).toEqual([{ type: 'math', raw: '$y$', text: 'y', display: false }]);
  });

  it('starts over after a price, so math later in the line is still found', () => {
    expect(math('It costs $5 and $x^2$ more.').map((m) => m.text)).toEqual(['x^2']);
  });

  it('an escaped dollar is a literal dollar', () => {
    expect(math('Pay \\$5 and \\$6$ now')).toEqual([]);
    expect(plain('Pay \\$5 and \\$6 now')).toBe('Pay $5 and $6 now');
    expect(math('\\$x$ and $y$').map((m) => m.text)).toEqual(['y']);
  });

  it('a dollar escaped inside math stays part of it', () => {
    expect(math('$\\$5$').map((m) => m.text)).toEqual(['\\$5']);
  });

  it('never matches inside code spans or fenced code', () => {
    expect(math('Run `echo $HOME$` now')).toEqual([]);
    expect(math('Use `\\(x\\)` or `$$y$$`')).toEqual([]);
    expect(math('```sh\necho $a$\n$$\nb\n$$\n\\[c\\]\n```')).toEqual([]);
    expect(math('$a `b$` c')).toEqual([]);
    expect(math('Text\n```\n$$\nx\n$$\n```')).toEqual([]);
  });

  it('leaves an unclosed delimiter as text, as it is while an answer streams', () => {
    for (const text of ['So $x^2 + ', 'So \\(x', 'So \\[x', '$$\nx = 1', 'So $$x']) {
      expect(math(text), text).toEqual([]);
    }
    expect(plain('So $x^2 + ')).toBe('So $x^2 + ');
    expect(plain('So \\(x')).toBe('So (x');
  });

  it('a display block may not span a blank line', () => {
    expect(math('$$\na\n\nb\n$$')).toEqual([]);
  });

  it('finds math in headings, lists and table cells', () => {
    expect(math('# Area $\\pi r^2$').map((m) => m.text)).toEqual(['\\pi r^2']);
    expect(math('- one $a$\n- two $b$').map((m) => m.text)).toEqual(['a', 'b']);
    expect(math('| x | y |\n|---|---|\n| $1$ | $\\alpha$ |').map((m) => m.text)).toEqual(['1', '\\alpha']);
  });

  describe('with bars in a table', () => {
    /** The table's cells as written, the header first. */
    const cells = (text: string): string[][] => {
      const table = lexer.lexer(text).find((t): t is Tokens.Table => t.type === 'table');
      return table ? [table.header, ...table.rows].map((row) => row.map((cell) => cell.text)) : [];
    };
    const HEAD = '| f | g |\n|---|---|\n';

    it.each([
      ['$|x|$', '|x|'],
      ['\\(|x|\\)', '|x|'],
      ['$$|x|$$', '|x|'],
      ['\\[|x|\\]', '|x|'],
      ['$P(A|B)$', 'P(A|B)'],
      ['$\\left|\\frac{a}{b}\\right|$', '\\left|\\frac{a}{b}\\right|'],
      ['$a \\\\| b$', 'a \\\\| b'],
    ])('%s stays in one cell', (formula, tex) => {
      const text = `${HEAD}| ${formula} | after |\n`;
      expect(cells(text)[1]).toEqual([formula, 'after']);
      expect(math(text).map((m) => m.text)).toEqual([tex]);
    });

    it('in the header too, which made it no table at all', () => {
      expect(cells('| $|x|$ | b |\n|---|---|\n| 1 | 2 |')).toEqual([
        ['$|x|$', 'b'],
        ['1', '2'],
      ]);
    });

    it('keeps the source as written, and what follows the table', () => {
      const text = `${HEAD}| $|x|$ | $|y|$ |\n\nAfter.`;
      expect(
        lexer
          .lexer(text)
          .map((t) => t.raw)
          .join(''),
      ).toBe(text);
    });

    it('leaves a row alone whose cells already fit, so two prices are never one formula', () => {
      expect(cells('|From$|To$|\n|---|---|\n|US$5|CA$|\n| $5 | $6 |')).toEqual([
        ['From$', 'To$'],
        ['US$5', 'CA$'],
        ['$5', '$6'],
      ]);
    });

    it('never moves a cell into another column to read two prices as one formula', () => {
      const row = (text: string) => cells(`| a | b | c |\n|---|---|---|\n${text}`)[1];
      expect(row('| $5 | CA$ | $|x|$ |')).toEqual(['$5', 'CA$', '$|x|$']);
      expect(row('|$|x|$|US$5|CA$|')).toEqual(['$|x|$', 'US$5', 'CA$']);
    });

    it('reads a row without spaces in the only way that fits its columns', () => {
      expect(cells(`${HEAD}|$5|$|x|$|`)[1]).toEqual(['$5', '$|x|$']);
      expect(cells(`${HEAD}|$|x|$|$|y|$|`)[1]).toEqual(['$|x|$', '$|y|$']);
      expect(cells(`${HEAD}|\\(|x|\\)|$5|`)[1]).toEqual(['\\(|x|\\)', '$5']);
    });

    it('leaves a row as written that can be read in two ways', () => {
      // $5 and CA$|US$, or $5|CA$ and US$.
      expect(cells(`${HEAD}|$5|CA$|US$|`)[1]).toEqual(['$5', 'CA$']);
    });

    it('keeps formulas whole in a row with more cells than columns', () => {
      expect(cells(`${HEAD}| $|x|$ | b | c |`)[1]).toEqual(['$|x|$', 'b']);
    });

    it('leaves code to the table, as everywhere else in Markdown', () => {
      expect(cells(`${HEAD}| \`$|x|$\` | b |`)[1]).toEqual(['`$', 'x']);
    });

    it('cells cut at a bar that is not in a formula are cut as before', () => {
      expect(cells(`${HEAD}| a | b | c |`)[1]).toEqual(['a', 'b']);
      expect(cells(`${HEAD}| $|x | b |`)[1]).toEqual(['$', 'x']);
      expect(cells(`${HEAD}| \\$5|x$ | b |`)[1]).toEqual(['\\$5', 'x$']);
    });
  });

  it('keeps emphasis and links working around math', () => {
    const tokens = walk(lexer.lexer('**bold** $x$ and [a link](https://example.com)'));
    expect(tokens.map((t) => t.type)).toEqual(expect.arrayContaining(['strong', 'math', 'link']));
  });

  it('empty delimiters are not math', () => {
    expect(math('$$ $$ and $ $ and \\(\\)')).toEqual([]);
  });
});
