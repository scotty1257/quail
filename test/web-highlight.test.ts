import { describe, expect, it } from 'vitest';
import { highlight, knownLanguage } from '../web/src/highlight';

/** Only the coloured pieces, as [kind, text] pairs. */
function coloured(code: string, lang: string): Array<[string | undefined, string]> {
  return highlight(code, lang)
    .filter((t) => t.kind)
    .map((t) => [t.kind, t.text]);
}

const SAMPLES: Array<[string, string]> = [
  ['ts', 'const x = "a\\"b"; // note\nif (x) return 0x1F + 1_000 + 2.5e3; /* c */ `t${1}`'],
  ['json', '{"a": [1, -2.5, true, null], "b": "x\\"y"}'],
  ['python', 'def f(x):\n    """doc\n    more"""\n    return "a" # c\n'],
  ['bash', 'if [ -f x ]; then echo "hi" # c\nfi\n'],
  ['sql', "SELECT id FROM t WHERE name = 'o''k' -- c\n"],
  ['diff', 'diff --git a/f b/f\nindex 1..2\n--- a/f\n+++ b/f\n@@ -1 +1 @@\n-old\n+new\n ctx\n'],
];

describe('highlight', () => {
  it('colours typescript keywords, strings, comments and numbers', () => {
    expect(coloured('const s = "a\\"b"; // hi\nlet n = 42;', 'ts')).toEqual([
      ['keyword', 'const'],
      ['string', '"a\\"b"'],
      ['comment', '// hi'],
      ['keyword', 'let'],
      ['number', '42'],
    ]);
  });

  it('colours block comments, hex and exponent numbers', () => {
    expect(coloured('/* c */ 0xFF 1_000 2.5e-3', 'ts')).toEqual([
      ['comment', '/* c */'],
      ['number', '0xFF'],
      ['number', '1_000'],
      ['number', '2.5e-3'],
    ]);
  });

  it('colours json strings, numbers and literals but not slashes', () => {
    expect(coloured('{"a": [1, true, null, "x\\"y"]}', 'json')).toEqual([
      ['string', '"a"'],
      ['number', '1'],
      ['keyword', 'true'],
      ['keyword', 'null'],
      ['string', '"x\\"y"'],
    ]);
    expect(coloured('// not a comment', 'json')).toEqual([]);
  });

  it('colours python hash comments and triple quotes', () => {
    expect(coloured('def f():\n    """a\nb"""  # c\n    return 1', 'python')).toEqual([
      ['keyword', 'def'],
      ['string', '"""a\nb"""'],
      ['comment', '# c'],
      ['keyword', 'return'],
      ['number', '1'],
    ]);
  });

  it('colours bash keywords, strings and comments', () => {
    expect(coloured('if true; then echo "a b" # go\nfi', 'bash')).toEqual([
      ['keyword', 'if'],
      ['keyword', 'then'],
      ['string', '"a b"'],
      ['comment', '# go'],
      ['keyword', 'fi'],
    ]);
  });

  it('colours sql case-insensitively with doubled quotes inside strings', () => {
    expect(coloured("select 1 from t where a = 'o''k' -- c", 'sql')).toEqual([
      ['keyword', 'select'],
      ['number', '1'],
      ['keyword', 'from'],
      ['keyword', 'where'],
      ['string', "'o''k'"],
      ['comment', '-- c'],
    ]);
  });

  it('marks diff lines by their first characters', () => {
    const tokens = highlight('--- a/f\n+++ b/f\n@@ -1 +1 @@\n-removed line\n+added line\n context\n', 'diff');
    expect(tokens.map((t) => [t.kind, t.text])).toEqual([
      ['meta', '--- a/f\n'],
      ['meta', '+++ b/f\n'],
      ['meta', '@@ -1 +1 @@\n'],
      ['removed', '-removed line\n'],
      ['added', '+added line\n'],
      [undefined, ' context\n'],
    ]);
  });

  it('keeps keywords to whole words', () => {
    expect(coloured('format returned classes', 'ts')).toEqual([]);
  });

  it('round-trips every sample and unterminated input', () => {
    const open = ['"abc', '/* never closed', "'''open", '`', "'x", 'a\n"b\nc'];
    for (const lang of ['ts', 'json', 'python', 'bash', 'sql', 'diff', 'toml', 'rust']) {
      for (const code of [...SAMPLES.map(([, c]) => c), ...open]) {
        expect(
          highlight(code, lang)
            .map((t) => t.text)
            .join(''),
        ).toBe(code);
      }
    }
  });

  it('runs unterminated strings to end of line and block comments to end of input', () => {
    expect(coloured('"abc\nlet', 'ts')).toEqual([
      ['string', '"abc'],
      ['keyword', 'let'],
    ]);
    expect(coloured('/* never\nclosed', 'ts')).toEqual([['comment', '/* never\nclosed']]);
  });

  it('returns one plain token for an unknown or missing language, and none for empty code', () => {
    expect(highlight('x = 1', 'brainfuck')).toEqual([{ text: 'x = 1' }]);
    expect(highlight('x = 1')).toEqual([{ text: 'x = 1' }]);
    expect(highlight('', 'ts')).toEqual([]);
  });

  it('merges adjacent plain text', () => {
    expect(highlight('a b c', 'ts')).toEqual([{ text: 'a b c' }]);
  });

  it('folds language aliases', () => {
    expect(knownLanguage('TypeScript')).toBe(knownLanguage('ts'));
    expect(knownLanguage('ts')).toBeDefined();
    expect(knownLanguage('nope')).toBeUndefined();
    expect(knownLanguage(undefined)).toBeUndefined();
  });

  it('tokenizes adversarial input in linear time', () => {
    const inputs = ['"' + '\\'.repeat(200_000), '/*'.repeat(100_000), '"\\\\'.repeat(60_000), "'''".repeat(60_000)];
    for (const code of inputs) {
      for (const lang of ['ts', 'python']) {
        const start = performance.now();
        const tokens = highlight(code, lang);
        expect(performance.now() - start).toBeLessThan(500);
        expect(tokens.map((t) => t.text).join('')).toBe(code);
      }
    }
  });
});
