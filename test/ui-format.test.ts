import { describe, expect, it } from 'vitest';
import { duration } from '../src/ui/components';
import { duration as fromDuration } from '../src/util/duration';
import { duration as fromFormat } from '../src/util/format';

describe('duration', () => {
  it('shows seconds, minutes and hours', () => {
    expect(duration(9.44)).toBe('9.4s');
    expect(duration(75)).toBe('1m 15s');
    expect(duration(3725)).toBe('1h 02m');
  });

  it('puts a space before each unit for quail web, as its tool rows write a time', () => {
    expect(duration(9.44, 'spaced')).toBe('9.4 s');
    expect(duration(0.04, 'spaced')).toBe('0.0 s');
    expect(duration(59.96, 'spaced')).toBe('1 min 0 s');
    expect(duration(75, 'spaced')).toBe('1 min 15 s');
    expect(duration(3725, 'spaced')).toBe('1 h 2 min');
    // The terminal's own stays packed.
    expect(duration(75, 'packed')).toBe('1m 15s');
  });

  it('is one function whether the terminal or the web imports it', () => {
    expect(fromFormat).toBe(fromDuration);
    expect(duration).toBe(fromDuration);
  });

  it('lives in a file that imports nothing from node:, so the browser bundle can take it', () => {
    const source = readFileSync(join(__dirname, '..', 'src', 'util', 'duration.ts'), 'utf8');
    expect(source).not.toMatch(/from\s+['"]node:/);
    expect(source).not.toMatch(/\bimport\b/);
  });
});

import { foundParts, historyMatch } from '../src/ui/input';

describe('historyMatch', () => {
  const h = ['npm test', 'git status', 'fix the parser', 'npm test', 'npm run build'];
  it('finds the newest match, case-insensitively', () => {
    expect(historyMatch(h, 'NPM')).toBe('npm run build');
    expect(historyMatch(h, 'pars')).toBe('fix the parser');
  });

  it('finds a word whichever way its accented letters were typed', () => {
    const [one, two] = ['NFC', 'NFD'].map((form) => 'find the café'.normalize(form));
    expect(historyMatch([one], 'CAFÉ'.normalize('NFD'))).toBe(one);
    expect(historyMatch([two], 'café'.normalize('NFC'))).toBe(two);
  });
  it('marks what was typed in the line it found, whole letters only', () => {
    expect(foundParts('npm run build', 'RUN')).toEqual(['npm ', 'run', ' build']);
    for (const [line, typed] of [
      ['NFC', 'NFD'],
      ['NFD', 'NFC'],
    ])
      expect(foundParts('été au café, e'.normalize(line), 'CAFÉ'.normalize(typed))).toEqual(['été au ', 'café', ', e']);
    // The first e that stands alone, not the letter under an accent.
    expect(foundParts('été e'.normalize('NFD'), 'e')).toEqual(['été ', 'e', '']);
    expect(foundParts('npm test', '')).toEqual(['npm test', '', '']);
  });
  it('steps to older distinct matches', () => {
    expect(historyMatch(h, 'npm', 1)).toBe('npm test');
    expect(historyMatch(h, 'npm', 2)).toBeUndefined();
  });
  it('empty query walks the whole history', () => {
    expect(historyMatch(h, '', 0)).toBe('npm run build');
    expect(historyMatch(h, '', 3)).toBe('git status');
  });
});

import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appendHistory, loadHistory } from '../src/ui/history';

describe('input history file', () => {
  it('round-trips entries, including multi-line ones', () => {
    const p = join(mkdtempSync(join(tmpdir(), 'qh-')), 'h.jsonl');
    expect(loadHistory(p)).toEqual([]);
    appendHistory('one', p);
    appendHistory('two\nlines', p);
    expect(loadHistory(p)).toEqual(['one', 'two\nlines']);
    appendHistory('x'.repeat(5000), p); // a big paste
    expect(loadHistory(p)).toHaveLength(2);
  });
});

import { expandPastes } from '../src/ui/input';

describe('paste chips', () => {
  it('expands chips back to the pasted text', () => {
    const pastes = new Map([
      [1, 'line a\nline b'],
      [2, 'x'],
    ]);
    expect(expandPastes('look: [pasted #1 · 2 lines] and [pasted #2 · 1 line] [pasted #9 · 3 lines]', pastes)).toBe(
      'look: line a\nline b and x [pasted #9 · 3 lines]',
    );
  });
});

describe('codeBlocks', () => {
  it('finds fenced blocks with their language', async () => {
    const { codeBlocks } = await import('../src/ui/clipboard');
    expect(codeBlocks('a\n```ts\nconst x = 1;\n```\nb\n```\nplain\n```')).toEqual([
      { lang: 'ts', code: 'const x = 1;' },
      { lang: '', code: 'plain' },
    ]);
  });
});

import * as markdown from '../src/ui/markdown';
import { detab, renderMarkdown } from '../src/ui/markdown';

describe('code highlighting (loaded on first use)', () => {
  it('still colours code blocks', () => {
    process.env.FORCE_COLOR = '1'; // read when cli-highlight loads, which is now (first code block)
    const out = renderMarkdown('```python\ndef f():\n    return 1\n```', 60);
    expect(out.replace(/\x1b\[[0-9;]*m/g, '')).toContain('def f():');
    expect(out).toMatch(/\x1b\[[0-9;]*m/);
  });
});

import { filterItems } from '../src/ui/components';

describe('filterItems', () => {
  const items = [
    { label: 'ornith-1.5:9b', value: 1, hint: '6.6 GB' },
    { label: 'qwen3.5:4b', value: 2, hint: '4.0 GB vision' },
    { label: 'qwen3.8:27b-mlx', value: 3, hint: 'too big for 24 GB RAM' },
  ];
  it('matches every word in label or hint, any case', () => {
    expect(filterItems(items, '').map((i) => i.value)).toEqual([1, 2, 3]);
    expect(filterItems(items, 'QWEN').map((i) => i.value)).toEqual([2, 3]);
    expect(filterItems(items, 'qwen vision').map((i) => i.value)).toEqual([2]);
    expect(filterItems(items, 'nothing')).toEqual([]);
  });
  it.each([
    ['NFC', 'NFD'],
    ['NFD', 'NFC'],
  ])('finds an accented word stored as %s and typed as %s', (stored, typed) => {
    const named = [{ label: 'Dinner at the café'.normalize(stored), value: 1 }, ...items];
    expect(filterItems(named, 'CAFÉ'.normalize(typed))).toEqual([named[0]]);
  });
});

describe('lists in the transcript', () => {
  const rows = (src: string) =>
    renderMarkdown(src, 40)
      .replace(/\x1b\[[0-9;]*m/g, '')
      .split('\n')
      .map((row) => row.trimEnd());

  it('draws every paragraph of an item under the item, not at the left edge', () => {
    expect(
      rows('1. Step one.\n\n   A second paragraph, long enough for two rows.\n\n   A third.\n2. Step two.'),
    ).toEqual([
      '1. Step one.',
      '',
      '   A second paragraph, long enough for',
      '   two rows.',
      '',
      '   A third.',
      '2. Step two.',
    ]);
  });

  it('and so the text after an inner list or a block of code', () => {
    expect(rows('- Outer\n\n  - Inner\n\n    More inner.\n\n  More outer.')).toEqual([
      '• Outer',
      '',
      '  ◦ Inner',
      '',
      '    More inner.',
      '',
      '  More outer.',
    ]);
    expect(rows('- Run:\n  ```\n  ls\n  ```\n  then look.').at(-1)).toBe('  then look.');
    expect(rows('- > Quoted.\n\n  Then this.')).toEqual(['• ▎ Quoted.', '', '  Then this.']);
  });

  it('draws a task’s box once, whether or not the list has blank lines', () => {
    expect(rows('- [x] Done\n- [ ] To do')).toEqual(['✔ Done', '○ To do']);
    expect(rows('- [x] Done\n\n- [ ] To do')).toEqual(['✔ Done', '○ To do']);
    expect(rows('- [x] Done\n\n  More on it.\n- [ ] To do\n\n  - [x] **Inner**')).toEqual([
      '✔ Done',
      '',
      '  More on it.',
      '○ To do',
      '',
      '  ✔ Inner',
    ]);
  });

  it('keeps a box that is only text', () => {
    expect(rows('- [x] Mark it [x]\n\n  [ ] is an empty box')).toEqual(['✔ Mark it [x]', '', '  [ ] is an empty box']);
  });
});

describe('code blocks in the transcript', () => {
  const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, '');
  const code = (n: number) =>
    '```js\n' + Array.from({ length: n }, (_, i) => `const a${i} = ${i};`).join('\n') + '\n```';

  it('expands tabs: Ink measures a tab as zero columns, the terminal does not', () => {
    expect(detab('\tx\t')).toBe('    x   ');
    // A pasted table keeps its columns: each tab runs to the next stop rather than a fixed four spaces.
    expect(detab('a\tbb\nccc\td')).toBe('a   bb\nccc d');
    expect(detab('\x1b[31mab\x1b[39m\tc')).toBe('\x1b[31mab\x1b[39m  c');
    expect(strip(renderMarkdown('```go\nfunc f() {\n\treturn\n}\n```', 60))).not.toContain('\t');
  });

  it('folds long code blocks to their first lines until expanded', () => {
    const folded = strip(renderMarkdown(code(40), 60, { collapse: true }));
    expect(folded).toContain('34 more lines');
    expect(folded).toContain('const a0');
    expect(folded).not.toContain('const a20');
    const full = strip(renderMarkdown(code(40), 60));
    expect(full).toContain('const a39');
  });

  it('shows the tail of a code block that is still being written', () => {
    const live = strip(
      renderMarkdown('```js\n' + Array.from({ length: 40 }, (_, i) => `const a${i} = ${i};`).join('\n'), 60, {
        collapse: true,
        tail: true,
      }),
    );
    expect(live).toContain('const a39');
    expect(live).not.toContain('const a0 ');
    expect(live).toContain('lines above');
  });

  it('only highlights the visible tail of a live code block, not the whole thing', () => {
    // Highlighting is the expensive part of a live block, so a 2000-line stream must not colour all of it.
    // (vi.spyOn can't replace a module-local binding, so count through the exported indirection.)
    const calls: string[] = [];
    const real = markdown.highlightSpy.highlight;
    markdown.highlightSpy.highlight = (code: string, opts: unknown) => {
      calls.push(code);
      return real(code, opts as never);
    };
    try {
      const code = Array.from({ length: 2000 }, (_, i) => `const a${i} = ${i};`).join('\n');
      renderMarkdown('```js\n' + code, 60, { collapse: true, tail: true });
      expect(calls).toHaveLength(1);
      expect(calls[0].split('\n')).toHaveLength(6); // CODE_PEEK, not 2000
    } finally {
      markdown.highlightSpy.highlight = real;
    }
  });

  it('wraps long code lines inside the panel instead of overflowing the width', () => {
    const out = strip(renderMarkdown('```\n' + 'x'.repeat(200) + '\n```', 60));
    for (const l of out.split('\n')) expect(l.length).toBeLessThanOrEqual(60);
  });
});

import { stripVTControlCharacters } from 'node:util';
import chalk from 'chalk';
import stringWidth from 'string-width';
import { meter } from '../src/ui/components';
import { colorAt, flow, gradient, mix } from '../src/ui/gradient';
import { bannerRows } from '../src/ui/quail';

describe('gradients', () => {
  it('mixes colours', () => {
    expect(mix('#000000', '#ffffff', 0)).toBe('#000000');
    expect(mix('#000000', '#ffffff', 1)).toBe('#ffffff');
    expect(mix('#000000', '#ff8000', 0.5)).toBe('#804000');
  });
  it('walks the stops, wrapping when cyclic', () => {
    const stops = ['#000000', '#ffffff', '#ff0000'];
    expect(colorAt(stops, 0)).toBe('#000000');
    expect(colorAt(stops, 0.5)).toBe('#ffffff');
    expect(colorAt(stops, 1)).toBe('#ff0000');
    expect(colorAt(stops, 2)).toBe('#ff0000'); // clamped
    expect(colorAt(stops, 1, true)).toBe('#000000'); // one full turn
    expect(colorAt(stops, -1 / 3, true)).toBe('#ff0000');
  });
  it('keeps the text intact', () => {
    expect(stripVTControlCharacters(gradient('quail rocks'))).toBe('quail rocks');
    expect(stripVTControlCharacters(flow('Pecking…', 7))).toBe('Pecking…');
  });
});

describe('context meter', () => {
  const plain = (p: number) => stripVTControlCharacters(meter(p));
  it('fills a segment per fifth, at least one once anything is used', () => {
    expect(plain(0)).toBe('▱▱▱▱▱');
    expect(plain(3)).toBe('▰▱▱▱▱');
    expect(plain(62)).toBe('▰▰▰▱▱');
    expect(plain(100)).toBe('▰▰▰▰▰');
    expect(plain(140)).toBe('▰▰▰▰▰');
  });
});

describe('header card', () => {
  const info = {
    version: '0.3.0',
    mode: 'code',
    model: 'ornith-1.5:9b',
    cwd: '~/repos/quail',
    tip: 'shift+tab modes · @ files · ! shell · /help',
  };
  const level = chalk.level;
  const rows = (width: number) => {
    chalk.level = 3;
    try {
      return bannerRows({ ...info, width }).map((r) => stripVTControlCharacters(r));
    } finally {
      chalk.level = level;
    }
  };
  it('fills exactly its width, so it never wraps', () => {
    for (const w of [72, 60, 46, 30]) {
      const r = rows(w);
      expect(r).toHaveLength(10);
      for (const row of r) expect(stringWidth(row)).toBe(w);
    }
  });
  it('draws the quail when there is room, and the details either way', () => {
    const wide = rows(72).join('\n');
    expect(wide).toContain('v0.3.0');
    expect(wide).toContain('code · ornith-1.5:9b');
    expect(wide).toContain('~/repos/quail');
    expect(rows(72)[1].slice(0, 26)).toMatch(/[▀▄]/); // the topknot
    expect(rows(46)[1].slice(0, 20)).not.toMatch(/[▀▄]/); // too narrow: wordmark only
  });
  it('trims long paths from the start and long models at the end', () => {
    chalk.level = 3;
    try {
      const r = bannerRows({
        ...info,
        width: 60,
        cwd: '~/' + 'deep/'.repeat(20) + 'project',
        model: 'a-very-long-model-name:with-a-tag-that-goes-on-and-on',
      }).map((x) => stripVTControlCharacters(x));
      expect(r[7]).toMatch(/…[a-z/]*\/project\s*$/);
      expect(r[6]).toMatch(/…/);
      for (const row of r) expect(stringWidth(row)).toBe(60);
    } finally {
      chalk.level = level;
    }
  });
  it('falls back to plain lines when very narrow', () => {
    const r = bannerRows({ ...info, width: 24 }).map((x) => stripVTControlCharacters(x));
    expect(r[0]).toContain('quail');
    for (const row of r) expect(stringWidth(row)).toBeLessThanOrEqual(24);
  });
});
