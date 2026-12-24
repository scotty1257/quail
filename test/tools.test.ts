import { describe, expect, it, vi } from 'vitest';
import { DEFAULTS } from '../src/config';
import { evaluate as evaluateExactly } from '../src/tools/calc';
import { parseDuckDuckGoLite, searchProvider } from '../src/tools/web';
import { toNumber } from '../src/util/fraction';

const evaluate = (expression: string) => toNumber(evaluateExactly(expression));

describe('calculate', () => {
  it.each([
    ['1 + 2 * 3', 7],
    ['(1 + 2) * 3', 9],
    ['-2^2', -4],
    ['2^3^2', 512],
    ['2^-1', 0.5],
    ['10 % 3', 1],
    ['2**10', 1024],
    ['5!', 120],
    ['sqrt(16) + abs(-3)', 7],
    ['round(3.14159, 2)', 3.14],
    ['log(1000)', 3],
    ['log(8, 2)', 3],
    ['max(1, 7, 3)', 7],
    ['1,250 * 2', 2500],
    ['3 × 4 ÷ 2', 6],
  ])('%s = %d', (expr, want) => expect(evaluate(expr)).toBeCloseTo(want, 10));

  it('rejects code and junk', () => {
    expect(() => evaluate('process.exit()')).toThrow();
    expect(() => evaluate('constructor(1)')).toThrow(/Unknown name/);
    expect(() => evaluate('2 +')).toThrow();
    expect(() => evaluate('(1 + 2')).toThrow();
    expect(() => evaluate('1 2')).toThrow();
  });
});

describe('calculate: commas', () => {
  it('keeps function arguments apart whatever their width', () => {
    expect(evaluate('max(100,200)')).toBe(200);
    expect(evaluate('min(500,750)')).toBe(500);
    expect(evaluate('hypot(300,400)')).toBe(500);
    expect(evaluate('round(1234.5,1)')).toBe(1234.5);
    expect(evaluate('log(8,2)')).toBeCloseTo(3, 10);
  });

  it('still reads thousands separators outside a call', () => {
    expect(evaluate('1,200 * 2')).toBe(2400);
    expect(evaluate('max(1,200 + 5, 3)')).toBe(205);
    expect(evaluate('1,234,567.5 + 1')).toBe(1234568.5);
    expect(evaluate('2 * (1,200)')).toBe(2400);
  });
});

describe('calculate: commas inside calls', () => {
  it('reads thousands in one-argument functions', () => {
    expect(evaluate('sqrt(1,000,000)')).toBe(1000);
    expect(evaluate('abs(-1,200)')).toBe(1200);
    expect(evaluate('sqrt(1,200)')).toBeCloseTo(34.641, 3);
    expect(evaluate('round(1,234.5)')).toBe(1235);
    expect(evaluate('round(1,234.5, 1)')).toBe(1234.5);
    expect(evaluate('max((1,200),3)')).toBe(1200);
  });

  it('refuses the wrong number of arguments', () => {
    expect(() => evaluate('sqrt(4,5)')).toThrow(/sqrt takes 1 argument/);
    expect(() => evaluate('pow(2)')).toThrow(/pow takes 2 arguments/);
    expect(() => evaluate('round(1,2,3)')).toThrow(/round takes 1 or 2/);
    expect(() => evaluate('max()')).toThrow();
  });
});

describe('duckduckgo', () => {
  const html = `
    <a rel="nofollow" href="https://example.com/a" class='result-link'>Example &amp; <b>A</b></a>
    <td class='result-snippet'>First <b>snippet</b> &#x27;quoted&#x27;</td>
    <a rel="nofollow" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.org%2Fb%3Fx%3D1&amp;rut=abc" class='result-link'>B</a>
    <td class='result-snippet'>Second</td>
    <a rel="nofollow" href="https://duckduckgo.com/y.js?ad_provider=x" class='result-link'>Ad</a>
    <td class='result-snippet'>Buy</td>`;

  it('parses titles, unwrapped URLs and snippets, skipping ads', () => {
    expect(parseDuckDuckGoLite(html, 10)).toEqual([
      { title: 'Example & A', url: 'https://example.com/a', snippet: "First snippet 'quoted'" },
      { title: 'B', url: 'https://example.org/b?x=1', snippet: 'Second' },
    ]);
    expect(parseDuckDuckGoLite(html, 1)).toHaveLength(1);
  });

  it('is the fallback provider when nothing else is configured', () => {
    // Every search key the provider chain reads, so a key in the developer's shell can't leak in.
    for (const key of ['TINYFISH_API_KEY', 'OLLAMA_API_KEY', 'BRAVE_API_KEY', 'FIRECRAWL_API_KEY'])
      vi.stubEnv(key, undefined);
    try {
      expect(searchProvider(structuredClone(DEFAULTS))).toBe('duckduckgo');
      expect(
        searchProvider({
          ...structuredClone(DEFAULTS),
          web: { provider: 'none', searxngUrl: '', origin: '', port: 4318 },
        }),
      ).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
