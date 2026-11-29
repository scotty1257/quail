import { beforeAll, describe, expect, it, vi } from 'vitest';
import { codeLines } from './perf/corpus';

// Colours on, so the comparison covers the escape codes too. cli-highlight reads this when it loads, on the first
// code block, so the module is imported after setting it.
vi.stubEnv('FORCE_COLOR', '1');
let md: typeof import('../src/ui/markdown');
beforeAll(async () => {
  md = await import('../src/ui/markdown');
});

const samples: Record<string, string[]> = {
  ts: codeLines(60),
  python: [
    'def greet(name):',
    '    """Say hello.',
    '',
    '    Over several lines, with a # that is not a comment.',
    '    """',
    "    s = f'hello {name}'  # a comment",
    "    return s + '''and",
    "    more'''",
    '',
    'class A(B):',
    '    @property',
    '    def x(self): return 1',
  ],
  bash: ['cat <<EOF > out.txt', 'line one $HOME', 'EOF', 'for f in *.ts; do', '  echo "$f" # note', 'done'],
  json: ['{', '  "a": [1, 2, 3],', '  "b": {"c": "d\\n"},', '  "e": true', '}'],
  go: [
    'package main',
    '',
    '/* multi',
    '   line */',
    'func main() {',
    '  s := `raw',
    'string`',
    '  fmt.Println(s)',
    '}',
  ],
  rust: ['fn main() {', '    let s = r#"raw', '    "#;', '    // comment', '    println!("{}", s);', '}'],
  html: ['<div class="x">', '<script>', 'const a = `t', 'q`;', '</script>', '<!-- a', 'comment -->', '</div>'],
  css: ['.a {', '  color: red; /* a', '  comment */', '}', '@media (max-width: 10px) {', '  .b { margin: 0 }', '}'],
  sql: ["SELECT a, 'multi", "line' FROM t", '-- note', 'WHERE b = 1;'],
  yaml: ['a: 1', 'b: |', '  block text', '  more', 'c: [1, 2]'],
};

/** Every prefix a stream of `chunk`-character pieces passes through. */
const prefixes = (text: string, chunk: number) => {
  const out: string[] = [];
  for (let i = chunk; i < text.length + chunk; i += chunk) out.push(text.slice(0, i));
  return out;
};

// The first two tests are CPU-bound (about 2 s and 1 s alone) and run past the default 5 s when the full suite loads
// every core, so they get a bound that only a real slowdown, such as the quadratic case, would reach.
describe('LiveHighlight', { timeout: 30_000 }, () => {
  it('renders every step of a streaming code block exactly as highlighting the whole block does', () => {
    for (const [lang, lines] of Object.entries(samples)) {
      const text = ['Here it is:', '', `\`\`\`${lang}`, ...lines, '```', '', 'Done.'].join('\n');
      for (const chunk of [1, 7, 16]) {
        const live = new md.LiveHighlight();
        for (const p of prefixes(text, chunk)) {
          const fresh = md.renderMarkdown(p, 80, { tail: true });
          expect(md.renderMarkdown(p, 80, { tail: true, live }), `${lang}, ${chunk}-char chunks, at ${p.length}`).toBe(
            fresh,
          );
        }
      }
    }
  });

  it('keeps the highlighting work proportional to a long streaming block, not to its square', () => {
    const code = codeLines(1000).join('\n');
    const text = `\`\`\`ts\n${code}\n`;
    const live = new md.LiveHighlight();
    for (const p of prefixes(text, 16)) md.renderMarkdown(p, 80, { tail: true, live });
    // Each chunk highlights the context (20 lines) and the new line, so the work grows with the block; without the
    // cache it would be about text.length² / 32 characters (~50 million for these 40,000).
    expect(live.work).toBeGreaterThan(0);
    expect(live.work).toBeLessThan(100 * text.length);
  });

  it('leaves folded blocks and the finished render alone', () => {
    const text = `\`\`\`ts\n${codeLines(40).join('\n')}\n`;
    const live = new md.LiveHighlight();
    expect(md.renderMarkdown(text, 80, { collapse: true, tail: true, live })).toBe(
      md.renderMarkdown(text, 80, { collapse: true, tail: true }),
    );
    expect(live.work).toBe(0);
  });
});
