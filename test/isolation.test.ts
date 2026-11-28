import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { describe, expect, inject, it } from 'vitest';
import { configDir, configPath, credentialsPath, dataDir, dbPath, historyPath, profilesDir } from '../src/paths';
import { changedPaths, snapshotTrees } from './home-guard';

const inside = (p: string, root: string) => p === root || p.startsWith(root + sep);

describe('test isolation', () => {
  it('gives every test file a temp HOME and temp quail directories', () => {
    expect(homedir().startsWith(tmpdir())).toBe(true);
    for (const p of [configDir(), dataDir(), configPath(), credentialsPath(), dbPath(), historyPath(), profilesDir()])
      expect(inside(p, homedir()), p).toBe(true);
  });

  it("never resolves a quail path into the developer's real folders", () => {
    const real = inject('realQuailDirs');
    expect(real.length).toBeGreaterThan(0);
    for (const p of [configDir(), dataDir(), dbPath(), credentialsPath()])
      for (const r of real) expect(inside(p, r), `${p} is inside ${r}`).toBe(false);
  });
});

describe('home guard', () => {
  it('reports created, modified and removed paths, and nothing for an untouched tree', () => {
    const root = mkdtempSync(join(tmpdir(), 'quail-guard-'));
    mkdirSync(join(root, 'sub'));
    writeFileSync(join(root, 'sub', 'keep.txt'), 'a');
    writeFileSync(join(root, 'edit.txt'), 'a');
    writeFileSync(join(root, 'gone.txt'), 'a');
    const before = snapshotTrees([root, join(root, 'missing')]);
    expect(changedPaths(before, snapshotTrees([root, join(root, 'missing')]))).toEqual([]);

    writeFileSync(join(root, 'edit.txt'), 'ab');
    utimesSync(join(root, 'edit.txt'), new Date(0), new Date(1000));
    rmSync(join(root, 'gone.txt'));
    writeFileSync(join(root, 'sub', 'new.txt'), 'x');
    mkdirSync(join(root, 'missing'));
    const changes = changedPaths(before, snapshotTrees([root, join(root, 'missing')]));
    expect(changes).toContain(`modified ${join(root, 'edit.txt')}`);
    expect(changes).toContain(`removed  ${join(root, 'gone.txt')}`);
    expect(changes).toContain(`created  ${join(root, 'sub', 'new.txt')}`);
    expect(changes).toContain(`created  ${join(root, 'missing')}`);
    expect(changes.some((c) => c.includes('keep.txt'))).toBe(false);
  });
});
