import { stripVTControlCharacters } from 'node:util';
import { describe, expect, it } from 'vitest';
import { renderMarkdown } from '../src/ui/markdown';

const plain = (src: string, width = 80) => stripVTControlCharacters(renderMarkdown(src, width));

describe('math in the terminal', () => {
  it('draws inline math as Unicode in place', () => {
    expect(plain('The area is $\\pi r^2$, and \\(a_{ij}\\) is an entry.')).toBe(
      'The area is πr², and aᵢⱼ is an entry.',
    );
  });

  it('draws a display block on its own lines, indented', () => {
    const out = plain('Einstein:\n\n$$\nE = mc^2\n$$\n\nDone.');
    expect(out).toBe('Einstein:\n\n    E = mc²\n\nDone.');
  });

  it('draws every line of a multi-line display block indented', () => {
    const out = plain('\\[\n\\begin{aligned} a &= b \\\\ c &= d \\end{aligned}\n\\]');
    expect(out).toBe('    a = b\n    c = d');
  });

  it('draws inline display math in place', () => {
    expect(plain('so $$\\frac{a+b}{2}$$ holds')).toBe('so (a+b)/2 holds');
  });

  it('leaves prices, escaped dollars and code alone', () => {
    expect(plain('It costs $5 and $10.')).toBe('It costs $5 and $10.');
    expect(plain('Pay \\$5 now.')).toBe('Pay $5 now.');
    expect(plain('Run `echo $x$` here.')).toBe('Run echo $x$ here.');
    expect(plain('```sh\necho $a$\n```')).toContain('echo $a$');
  });

  it('draws a formula with bars whole in a table cell', () => {
    const out = plain('| f | g |\n|---|---|\n| $|x|$ | $a \\mid b$ |\n| $P(A|B)$ | 2 |');
    expect(out.split('\n').slice(3, 5)).toEqual(['│ |x|    │ a | b │', '│ P(A|B) │ 2     │']);
  });

  it('shows an unclosed delimiter as the text it is, as while streaming', () => {
    expect(plain('So $x^2 +')).toBe('So $x^2 +');
  });
});
