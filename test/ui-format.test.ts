import { describe, expect, it } from 'vitest';
import { duration } from '../src/ui/components';

describe('duration', () => {
  it('shows seconds, minutes and hours', () => {
    expect(duration(9.44)).toBe('9.4s');
    expect(duration(75)).toBe('1m 15s');
    expect(duration(3725)).toBe('1h 02m');
  });
});

import { historyMatch } from '../src/ui/input';

describe('historyMatch', () => {
  const h = ['npm test', 'git status', 'fix the parser', 'npm test', 'npm run build'];
  it('finds the newest match, case-insensitively', () => {
    expect(historyMatch(h, 'NPM')).toBe('npm run build');
    expect(historyMatch(h, 'pars')).toBe('fix the parser');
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

import { mkdtempSync } from 'node:fs';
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
    const pastes = new Map([[1, 'line a\nline b'], [2, 'x']]);
    expect(expandPastes('look: [pasted #1 · 2 lines] and [pasted #2 · 1 line] [pasted #9 · 3 lines]', pastes)).toBe('look: line a\nline b and x [pasted #9 · 3 lines]');
  });
});

describe('codeBlocks', () => {
  it('finds fenced blocks with their language', async () => {
    const { codeBlocks } = await import('../src/ui/app');
    expect(codeBlocks('a\n```ts\nconst x = 1;\n```\nb\n```\nplain\n```')).toEqual([
      { lang: 'ts', code: 'const x = 1;' },
      { lang: '', code: 'plain' },
    ]);
  });
});

import { renderMarkdown } from '../src/ui/markdown';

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
});
