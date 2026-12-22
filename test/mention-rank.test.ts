import { describe, expect, it } from 'vitest';
import { completePaths } from '../src/interaction/mentionpaths';
import { complete } from '../src/ui/complete';

const PATHS = [
  'README.md',
  'docs/restore.md',
  'src/deep/er/store.js',
  'src/store.js',
  'src/views/Composer.tsx',
  'store/index.js',
  'docs/',
  'src/',
  'src/views/',
  'store/',
];
const terminal = (typed: string) =>
  complete(`@${typed}`, typed.length + 1, [], PATHS)?.items.map((i) => i.label.slice(1));

describe('a file found by its name after @', () => {
  it('is offered on the page and in the terminal: paths starting with it, then names, then names containing it', () => {
    const order = ['store/index.js', 'store/', 'src/store.js', 'src/deep/er/store.js', 'docs/restore.md'];
    expect(completePaths(PATHS, 'store')).toEqual(order);
    // The terminal puts the shorter of two equal matches first.
    expect(terminal('store')).toEqual(['store/', ...order.filter((p) => p !== 'store/')]);
  });

  it('is found by any part of its path, whatever the case', () => {
    expect(completePaths(PATHS, 'views/comp')).toEqual(['src/views/Composer.tsx']);
    expect(completePaths(PATHS, 'composer')).toEqual(['src/views/Composer.tsx']);
    expect(terminal('views/comp')).toEqual(['src/views/Composer.tsx']);
  });

  it('keeps the listing order inside a folder, the cap, and the refusal to leave the folder', () => {
    expect(completePaths(PATHS, 'src/', 3)).toEqual(['src/deep/er/store.js', 'src/store.js', 'src/views/Composer.tsx']);
    expect(completePaths(PATHS, 'store', 3)).toHaveLength(3);
    for (const p of ['../store', '/store', '~/store']) expect(completePaths(PATHS, p)).toEqual([]);
  });
});
