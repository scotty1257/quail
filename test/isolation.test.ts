import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, sep } from 'node:path';
import { describe, expect, inject, it } from 'vitest';
import { configDir, configPath, credentialsPath, dataDir, dbPath, historyPath, profilesDir } from '../src/paths';
import { ownTempFolder } from './global-setup';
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

describe("the run's temp folder", () => {
  it('is its own, so that a run leaves nothing in the shared one', () => {
    expect(basename(tmpdir())).toMatch(/^quail-run-/);
  });

  it('is in /tmp, also when TMPDIR names the temp folder a Mac gives each user, or one that is gone', () => {
    for (const TMPDIR of [undefined, '/var/folders/ab/cd/T/', '/tmp/quail-no-such-folder', process.cwd()]) {
      const env: NodeJS.ProcessEnv = { TMPDIR };
      const remove = ownTempFolder(env);
      expect(dirname(env.TMPDIR ?? ''), `${TMPDIR}`).toBe('/tmp');
      remove();
      expect(env.TMPDIR).toBe(TMPDIR);
    }
  });

  it('is in the folder TMPDIR names when that is in /tmp', () => {
    const mine = mkdtempSync('/tmp/quail-own-');
    const env: NodeJS.ProcessEnv = { TMPDIR: mine };
    const remove = ownTempFolder(env);
    expect(realpathSync(dirname(env.TMPDIR ?? ''))).toBe(realpathSync(mine));
    remove();
    rmSync(mine, { recursive: true, force: true });
  });

  it('goes with everything in it, and the environment is as it was', () => {
    const env: NodeJS.ProcessEnv = { TMPDIR: '/before' };
    const remove = ownTempFolder(env);
    const own = env.TMPDIR ?? '';
    writeFileSync(join(own, 'left.txt'), 'x');
    remove();
    expect(existsSync(own)).toBe(false);
    expect(env.TMPDIR).toBe('/before');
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
