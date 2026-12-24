import * as fs from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { docSources } from '../src/apidocs/sources';
import { expandMentions } from '../src/attachments';
import { DEFAULTS } from '../src/config';
import { listMentionPaths } from '../src/interaction/mentionpaths';
import { codeMap } from '../src/repo/codemap';
import { listProjectFiles, projectFiles } from '../src/repo/project';
import { listTree } from '../src/repo/tree';
import { tempDir } from './helpers';

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    opendirSync: vi.fn(actual.opendirSync),
    readdirSync: vi.fn(actual.readdirSync),
    statSync: vi.fn(actual.statSync),
    realpathSync: Object.assign(actual.realpathSync.bind(null), { native: vi.fn(actual.realpathSync.native) }),
  };
});

/**
 * Opening a session outside a git repository listed the whole tree before keeping the first 2,000 paths: 167 s with
 * the event loop blocked in a folder of 1.3 million (#204). These count the folders a walk opens instead of timing it.
 */
const opendir = vi.mocked(fs.opendirSync);
const readdir = vi.mocked(fs.readdirSync);
const actual = await vi.importActual<typeof import('node:fs')>('node:fs');

const clearCounts = () => {
  opendir.mockClear();
  readdir.mockClear();
};
beforeEach(clearCounts);
afterEach(() => {
  opendir.mockImplementation(actual.opendirSync);
});

/** The folders opened since the last clear; a recursive listing opens every one under its path. */
function foldersOpened(): string[] {
  const listed = readdir.mock.calls.flatMap(([path, options]) => {
    const recursive = typeof options === 'object' && options !== null && 'recursive' in options && options.recursive;
    if (!recursive) return [String(path)];
    const below = actual.readdirSync(path, { recursive: true, withFileTypes: true });
    return [String(path), ...below.filter((e) => e.isDirectory()).map((e) => join(e.parentPath, e.name))];
  });
  return [...opendir.mock.calls.map(([path]) => String(path)), ...listed];
}

/** Writes empty files, with the folders they sit in. */
function writeTree(root: string, files: string[]) {
  for (const f of files) {
    fs.mkdirSync(join(root, f, '..'), { recursive: true });
    fs.writeFileSync(join(root, f), '');
  }
}

/** The list as it was built before the walk was bounded. It is in the conversation's cached prefix: no byte may move. */
const listedInFull = (root: string) =>
  (actual.readdirSync(root, { recursive: true, encoding: 'utf8' }) as string[])
    .filter((f) => !/(^|\/)(node_modules|\.git|dist|build|\.venv|__pycache__)(\/|$)/.test(f))
    .slice(0, 2000);

/** Every folder opened from now on is this one: `size` entries from `name`, all of them folders or all files. */
function everyFolderHolds(size: number, name: (i: number) => string, folders: boolean) {
  let read = 0;
  opendir.mockImplementation(() => {
    let i = 0;
    const entry = () => ({ name: name(i++), isDirectory: () => folders, isSymbolicLink: () => false });
    const readSync = () => {
      read++;
      return i < size ? entry() : null;
    };
    return { readSync, closeSync() {} } as unknown as fs.Dir;
  });
  return { entriesRead: () => read };
}

describe('the project file list outside a repository', () => {
  it('is the same list in the same order as a full recursive listing', () => {
    const root = tempDir('walk');
    writeTree(root, [
      'b/x/1.ts',
      'b/2.ts',
      'a/y/z/3.ts',
      'Z.md',
      'a.md',
      'é.md',
      '～.md',
      '😀.md',
      '.env',
      'lib-2/4.ts',
    ]);
    writeTree(root, ['node_modules/p/index.js', 'a/dist/out.js', 'a/build', 'b/.git/HEAD', 'distant/5.ts', 'lib/6.ts']);
    fs.symlinkSync(join(root, 'b'), join(root, 'a', 'linked'));
    fs.symlinkSync(join(root, 'missing'), join(root, 'broken'));
    fs.symlinkSync(join(root, 'Z.md'), join(root, 'linked.md'));
    const files = projectFiles(root);
    expect(files).toEqual(listedInFull(root));
    expect(files).toEqual(expect.arrayContaining(['a/linked/x/1.ts', 'broken', 'a/y/z/3.ts', '😀.md']));
  });

  it('stops opening folders once it has the 2,000 paths it keeps', () => {
    const root = tempDir('walk');
    const folders = Array.from({ length: 300 }, (_, i) => `d${String(i).padStart(3, '0')}`);
    writeTree(
      root,
      folders.flatMap((d) => Array.from({ length: 10 }, (_, i) => `${d}/${i}.ts`)),
    );
    clearCounts();
    const files = projectFiles(root);
    // The 300 folders are the first 300 paths; ten files in each of the next 170 make 2,000.
    expect(foldersOpened()).toHaveLength(1 + 170);
    expect(files).toEqual(listedInFull(root));
  });

  it('never opens the folders it leaves out', () => {
    const root = tempDir('walk');
    writeTree(root, ['src/a.ts', 'node_modules/p/lib/index.js', '.git/objects/ab/cd', 'src/__pycache__/a.pyc']);
    clearCounts();
    expect(projectFiles(root)).toEqual(['src', 'src/a.ts']);
    expect(foldersOpened()).toEqual([root, join(root, 'src')]);
  });

  it('follows a link to its own parent only as far as the limit', () => {
    const root = tempDir('walk');
    writeTree(root, ['a.ts', 'b.ts']);
    for (const name of ['l1', 'l2', 'l3']) fs.symlinkSync(root, join(root, name));
    clearCounts();
    expect(projectFiles(root)).toHaveLength(2000);
    expect(foldersOpened().length).toBeLessThanOrEqual(2000);
  });

  it('reads only part of one enormous folder', () => {
    const { entriesRead } = everyFolderHolds(Number.POSITIVE_INFINITY, (i) => `${i}.log`, false);
    expect(projectFiles(tempDir('walk'))).toHaveLength(2000);
    expect(entriesRead()).toBeLessThanOrEqual(50_000);
  });

  it('says which paths a cut list speaks for: those up to its last one', () => {
    const root = tempDir('walk');
    writeTree(root, ['b/x/1.ts', 'b/2.ts', 'a/y/z/3.ts', 'Z.md', '～.md', '😀.md', 'a-b/4.ts', 'a/5.ts', 'a.md']);
    const all = listedInFull(root);
    expect(listTree(root, 1000).paths).toEqual(all);
    for (let limit = 1; limit < all.length; limit++) {
      const { covers } = listTree(root, limit);
      expect(all.filter(covers), `cut at ${limit}`).toEqual(all.slice(0, limit));
    }
  });

  it('speaks for no path it leaves out, or in a folder it read in part or not at all', () => {
    const root = tempDir('walk');
    writeTree(root, ['src/a.ts', 'private/b.ts']);
    opendir.mockImplementation((path) => {
      if (String(path).endsWith('private')) throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
      return actual.opendirSync(path);
    });
    const { paths, covers } = listTree(root, 1000);
    expect(paths).toEqual(['private', 'src', 'src/a.ts']);
    expect(['private', 'private/b.ts', 'private/c/d.ts', 'src/new.ts', 'private.ts'].filter(covers)).toEqual([
      'private',
      'src/new.ts',
      'private.ts',
    ]);
    expect(listTree(root, 1000, new Set(['dist'])).covers('src/dist/out.js')).toBe(false);
    everyFolderHolds(Number.POSITIVE_INFINITY, (i) => `${i}.log`, false);
    expect(listTree(root, 100_000).covers('new.log')).toBe(false);
  });

  it('is undefined when the folder itself cannot be read', () => {
    opendir.mockImplementation(() => {
      throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
    });
    expect(listProjectFiles(tempDir('walk'))).toBeUndefined();
  });
});

describe('the other walks a session start or a keystroke runs', () => {
  it('@ completion outside a repository reads only part of one enormous folder', () => {
    const { entriesRead } = everyFolderHolds(Number.POSITIVE_INFINITY, (i) => `${i}.log`, false);
    expect(listMentionPaths(tempDir('walk'))).toHaveLength(3001);
    expect(entriesRead()).toBeLessThanOrEqual(50_000);
  });

  it('@ completion outside a repository keeps its order: each folder followed by what it holds', () => {
    const root = tempDir('walk');
    writeTree(root, ['b/2.ts', 'b/deep/3.ts', 'Z.md', 'a.md', 'é.md', '.hidden/4.ts', 'node_modules/p/index.js']);
    expect(listMentionPaths(root)).toEqual(['Z.md', 'a.md', 'b/', 'b/2.ts', 'b/deep/', 'é.md']);
  });

  it('an attached folder reads only part of an enormous one, and shows its first 200 entries', () => {
    const cwd = tempDir('walk');
    const { entriesRead } = everyFolderHolds(
      Number.POSITIVE_INFINITY,
      (i) => `${String(i).padStart(9, '0')}.log`,
      false,
    );
    const { text } = expandMentions('look in @.', cwd, { allow: [], deny: ['read_file(*7.log)'], ask: [] });
    const shown = text.match(/^\d+\.log$/gm) ?? [];
    expect(shown).toHaveLength(200);
    expect(shown.filter((name) => name.endsWith('7.log'))).toEqual([]);
    expect(entriesRead()).toBeLessThanOrEqual(50_000);
  });

  it('an attached folder checks no more entries against the rules than it needs', () => {
    const cwd = tempDir('walk');
    writeTree(
      cwd,
      Array.from({ length: 1000 }, (_, i) => `f${String(i).padStart(4, '0')}.txt`),
    );
    const realpath = vi.mocked(fs.realpathSync.native);
    realpath.mockClear();
    const { text } = expandMentions('look in @.', cwd, { allow: [], deny: ['read_file(f00*)'], ask: [] });
    const shown = text.match(/^f\d+\.txt$/gm) ?? [];
    expect([shown[0], shown.at(-1), shown.length]).toEqual(['f0100.txt', 'f0299.txt', 200]);
    // Each check resolves the entry's real path: 100 left out, 200 shown.
    const checked = realpath.mock.calls.filter(([path]) => String(path).endsWith('.txt'));
    expect(checked).toHaveLength(300);
  });

  it('the search for API docs ends in a folder that never does', () => {
    const cwd = tempDir('walk');
    everyFolderHolds(100, (i) => `d${i}.md`, true);
    const config = { ...structuredClone(DEFAULTS), apiDocs: { paths: [cwd], auto: true } };
    expect(docSources(config, cwd).files.length).toBeGreaterThan(0);
    expect(foldersOpened().length).toBeLessThanOrEqual(501);
  });

  it('the plain code map reads at most 3,000 source files and counts the rest as not shown', () => {
    const cwd = tempDir('walk');
    const files = Array.from({ length: 5000 }, (_, i) => `f${i}.ts`);
    vi.mocked(fs.statSync).mockClear();
    expect(codeMap(cwd, files)).toBe('… 2000 more files not shown (use grep)');
    expect(vi.mocked(fs.statSync)).toHaveBeenCalledTimes(3000);
  });
});
