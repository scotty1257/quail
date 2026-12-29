import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { dataDir } from '../src/paths';
import { writeAskReason } from '../src/tools/fs';
import { isToolPicturePath, runsLaterReason, secretPathReason } from '../src/tools/sensitive';

describe('names that run later or hold secrets', () => {
  it('launch agents and daemons, ~/.gitconfig and ~/.config/git run later', () => {
    for (const rel of [
      'Library/LaunchAgents/x.plist',
      'library/launchdaemons/x.plist',
      '.gitconfig',
      '.config/git/config',
      '.config/git/hooks/pre-commit',
    ])
      expect(runsLaterReason(rel), rel).toBeDefined();
    expect(runsLaterReason('src/library/agents.ts')).toBeUndefined();
    expect(runsLaterReason('.config/gitlab.yml')).toBeUndefined();
  });

  it('a long s or another case does not get past the names', () => {
    expect(runsLaterReason('.huſky/pre-commit')).toBeDefined();
    expect(runsLaterReason('.GIT/hooks/x')).toBeDefined();
    expect(runsLaterReason('.quaiL/settings.json')).toBeDefined();
    const home = realpathSync(homedir());
    mkdirSync(join(home, '.ssh'), { recursive: true });
    expect(secretPathReason(join(home, '.ſsh', 'id_rsa'), home)).toBeDefined();
  });

  it('write_file asks about a launch agent in the home folder', () => {
    const home = realpathSync(homedir());
    expect(writeAskReason(home, join(home, 'Library', 'LaunchAgents', 'x.plist'))).toMatch(/launch/i);
  });
});

describe('isToolPicturePath', () => {
  it('is the real .quail/images folder and the pictures directly in it, nothing else under .quail', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'quail-pictures-')));
    const images = join(root, '.quail', 'images');
    mkdirSync(join(images, 'sub'), { recursive: true });
    writeFileSync(join(images, 'a.png'), 'png');
    writeFileSync(join(images, 'b.JPG'), 'jpg');
    writeFileSync(join(images, 'notes.txt'), '');
    writeFileSync(join(images, 'sub', 'c.png'), 'png');
    writeFileSync(join(root, '.quail', 'settings.toml'), '');
    symlinkSync('../settings.toml', join(images, 'link.png'));
    expect(isToolPicturePath(images, root)).toBe(true);
    expect(isToolPicturePath(join(images, 'a.png'), root)).toBe(true);
    expect(isToolPicturePath(join(images, 'b.JPG'), root)).toBe(true);
    for (const p of ['notes.txt', 'sub', 'sub/c.png', 'link.png', 'missing.png', '../settings.toml'])
      expect(isToolPicturePath(join(images, p), root), p).toBe(false);
    expect(isToolPicturePath(join(root, '.quail'), root)).toBe(false);
  });

  it('a symlinked .quail is not the picture folder', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'quail-pictures-')));
    mkdirSync(join(root, 'elsewhere', 'images'), { recursive: true });
    writeFileSync(join(root, 'elsewhere', 'images', 'a.png'), 'png');
    const project = join(root, 'project');
    mkdirSync(project);
    symlinkSync(join(root, 'elsewhere'), join(project, '.quail'));
    expect(isToolPicturePath(join(project, '.quail', 'images', 'a.png'), project)).toBe(false);
  });
});

describe('the money records are secret', () => {
  afterEach(() => vi.unstubAllEnvs());

  it.each(['money.db', 'money.db-wal', 'money.db-shm', 'money.db-journal', 'money-backups', 'money-backups/a.db'])(
    '%s in the data folder',
    (name) => {
      expect(secretPathReason(join(dataDir(), name))).toMatch(/money records/);
    },
  );

  it('wherever QUAIL_MONEY_DB puts them', () => {
    const folder = realpathSync(mkdtempSync(join(tmpdir(), 'quail-money-')));
    vi.stubEnv('QUAIL_MONEY_DB', join(folder, 'mine.sqlite'));
    expect(secretPathReason(join(folder, 'mine.sqlite'))).toMatch(/money records/);
    expect(secretPathReason(join(folder, 'money-backups', 'a.db'))).toMatch(/money records/);
  });
});
