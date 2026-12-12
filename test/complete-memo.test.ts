import { describe, expect, it, vi } from 'vitest';
import { createPathCache } from '../src/interaction/mentionpaths';
import { type Completion, createCompleter, fuzzyScore } from '../src/ui/complete';
import { filePaths } from './perf/corpus';

/** The completer before memoisation: score every path for every call. */
function reference(value: string, cursor: number, paths: string[], limit = 8): Completion | undefined {
  const m = value.slice(0, cursor).match(/(?:^|\s)@((?:[^\s\\]|\\ )*)$/);
  if (!m) return;
  const q = m[1].replace(/\\ /g, ' ');
  const ranked = paths
    .map((p) => ({ p, s: fuzzyScore(q, p) }))
    .filter((x): x is { p: string; s: number } => x.s !== undefined)
    .sort((a, b) => a.s - b.s)
    .slice(0, limit);
  if (!ranked.length) return;
  return {
    start: cursor - m[1].length - 1,
    end: cursor,
    items: ranked.map(({ p }) => ({
      value: `@${p.replace(/ /g, '\\ ')}${p.endsWith('/') ? '' : ' '}`,
      label: `@${p}`,
    })),
  };
}

const paths = [...filePaths(3000), 'docs/My Notes.md', 'README.md', 'src/ui/app.tsx', 'src/apple/x.ts'];

describe('memoised @path completion', () => {
  it('gives the same suggestions as scoring every path, while typing, backspacing and retyping', () => {
    const complete = createCompleter();
    const typed = ['@file_12_GAM', '@srcapp', '@My\\ No', '@zzz', '@', '@pkg3/src/module'];
    for (const t of typed) {
      const seq = [...Array.from({ length: t.length }, (_, k) => t.slice(0, k + 1)), t.slice(0, 3), t];
      for (const q of seq) {
        const v = `look at ${q}`;
        expect(complete(v, v.length, [], paths)).toEqual(reference(v, v.length, paths));
      }
    }
  });

  it("doesn't score the paths again for a query it has ranked, and narrows a longer query to earlier matches", () => {
    const score = vi.fn(fuzzyScore);
    const complete = createCompleter(score);
    complete('@file_1', 7, [], paths);
    expect(score).toHaveBeenCalledTimes(paths.length);
    score.mockClear();
    complete('@file_1', 7, [], paths); // a re-render (spinner tick) with the same input
    expect(score).not.toHaveBeenCalled();
    complete('@file_12', 8, [], paths);
    const matches = paths.filter((p) => fuzzyScore('file_1', p) !== undefined).length;
    expect(score).toHaveBeenCalledTimes(matches);
    expect(matches).toBeLessThan(paths.length);
  });

  it('starts over when the path list changes', () => {
    const score = vi.fn(fuzzyScore);
    const complete = createCompleter(score);
    complete('@app', 4, [], paths);
    const next = [...paths, 'src/new-app.ts'];
    score.mockClear();
    expect(complete('@app', 4, [], next)?.items.map((i) => i.label)).toContain('@src/new-app.ts');
    expect(score).toHaveBeenCalledTimes(next.length);
  });
});

describe('createPathCache', () => {
  it('lists a folder once within the TTL, again after it, and keeps the same array when nothing changed', () => {
    let now = 0;
    let files = ['a.ts', 'b.ts'];
    const list = vi.fn(() => [...files]);
    const get = createPathCache(list, 10_000, () => now);
    const first = get('/repo');
    now = 9_999;
    expect(get('/repo')).toBe(first);
    expect(list).toHaveBeenCalledTimes(1);
    now = 10_000;
    expect(get('/repo')).toBe(first); // listed again, same files: same array, so rankings stay memoised
    expect(list).toHaveBeenCalledTimes(2);
    files = ['a.ts', 'b.ts', 'c.ts'];
    now = 20_000;
    expect(get('/repo')).toEqual(['a.ts', 'b.ts', 'c.ts']);
    get('/other');
    expect(list).toHaveBeenCalledTimes(4);
  });
});
