import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ensureConfigFile, loadConfig, readPersona } from '../src/config';
import * as paths from '../src/paths';
import { closeDb, getDb, takeDbRecovery } from '../src/store/db';
import { realTempDir } from './helpers';

afterEach(() => vi.unstubAllEnvs());

describe('paths', () => {
  it('follows the environment as it is when called, not when the module loaded', () => {
    vi.stubEnv('QUAIL_CONFIG_DIR', '/a/config');
    vi.stubEnv('QUAIL_DATA_DIR', '/a/data');
    vi.stubEnv('QUAIL_DB', '');
    vi.stubEnv('QUAIL_PROFILES_DIR', '');
    expect(paths.configPath()).toBe('/a/config/config.toml');
    expect(paths.personaPath()).toBe('/a/config/persona.md');
    expect(paths.commandsDir()).toBe('/a/config/commands');
    expect(paths.agentsDir()).toBe('/a/config/agents');
    expect(paths.credentialsPath()).toBe('/a/config/credentials.json');
    expect(paths.profilesDir()).toBe('/a/config/profiles');
    expect(paths.historyPath()).toBe('/a/data/history.jsonl');
    vi.stubEnv('QUAIL_DATA_DIR', '/b/data');
    expect(paths.dataDir()).toBe('/b/data');
  });

  it('falls back to the XDG directories, then to HOME', () => {
    vi.stubEnv('QUAIL_CONFIG_DIR', '');
    vi.stubEnv('QUAIL_DATA_DIR', '');
    vi.stubEnv('XDG_CONFIG_HOME', '/x/cfg');
    vi.stubEnv('XDG_DATA_HOME', '/x/data');
    expect(paths.configDir()).toBe('/x/cfg/quail');
    expect(paths.dataDir()).toBe('/x/data/quail');
    vi.stubEnv('XDG_CONFIG_HOME', '');
    vi.stubEnv('XDG_DATA_HOME', '');
    vi.stubEnv('HOME', '/h');
    expect(paths.configDir()).toBe('/h/.config/quail');
    expect(paths.dataDir()).toBe('/h/.local/share/quail');
  });

  it('QUAIL_PROFILES_DIR and QUAIL_DB override their one location', () => {
    vi.stubEnv('QUAIL_DATA_DIR', '/d');
    vi.stubEnv('QUAIL_PROFILES_DIR', '/p');
    expect(paths.profilesDir()).toBe('/p');
    vi.stubEnv('QUAIL_DB', ':memory:');
    expect(paths.dbPath()).toBe(':memory:');
    delete process.env.QUAIL_DB;
    expect(paths.dbPath()).toBe('/d/quail.db');
  });

  it('QUAIL_VOICE_DIR overrides the voice models folder, else it is voice in the data directory', () => {
    vi.stubEnv('QUAIL_DATA_DIR', '/d');
    vi.stubEnv('QUAIL_VOICE_DIR', '');
    expect(paths.voiceDir()).toBe('/d/voice');
    vi.stubEnv('QUAIL_VOICE_DIR', '/app/voice');
    expect(paths.voiceDir()).toBe('/app/voice');
  });

  it('keeps locks in QUAIL_STATE_DIR, else in the XDG state folder, else under HOME', () => {
    vi.stubEnv('HOME', '/h');
    vi.stubEnv('XDG_STATE_HOME', '/x/state');
    vi.stubEnv('QUAIL_STATE_DIR', '/s');
    expect(paths.stateDir()).toBe('/s');
    vi.stubEnv('QUAIL_STATE_DIR', '');
    expect(paths.stateDir()).toBe('/x/state/quail');
    vi.stubEnv('XDG_STATE_HOME', '');
    expect(paths.stateDir()).toBe('/h/.local/state/quail');
  });

  it("puts the assistant's own files in the config and data folders", () => {
    vi.stubEnv('QUAIL_CONFIG_DIR', '/c');
    vi.stubEnv('QUAIL_DATA_DIR', '/d');
    vi.stubEnv('QUAIL_DB', undefined);
    expect(paths.epochPath()).toBe(`/c/assistant-${paths.dbName()}.json`);
    expect(paths.mailPasswordPath()).toBe('/c/mail-password');
    expect(paths.recallDir()).toBe('/d/recall');
    expect(paths.demosDir()).toBe('/d/demos');
    expect(paths.keptDir()).toBe('/d/kept');
    expect(paths.picturesDir()).toBe('/d/pictures');
    vi.stubEnv('QUAIL_CONFIG_DIR', '/c2');
    vi.stubEnv('QUAIL_DATA_DIR', '/d2');
    expect(paths.mailPasswordPath()).toBe('/c2/mail-password');
    expect(paths.keptDir()).toBe('/d2/kept');
  });

  it('keeps a damaged database private where quail.db is a link to it', () => {
    const base = realTempDir('set-aside');
    const link = join(base, 'data', 'quail.db');
    mkdirSync(join(base, 'data'));
    writeFileSync(join(base, 'real.db'), 'no database');
    symlinkSync('../real.db', link);
    vi.stubEnv('QUAIL_DB', link);
    const isPrivate = (path: string) =>
      paths.ownPrivatePaths().some((own) => (own.isStart ? path.startsWith(own.path) : own.path === path));
    expect(isPrivate(join(base, 'real.db'))).toBe(true);
    try {
      getDb();
      // What is set aside is the file, beside where it was: the link leads to the new database.
      const [setAside, ...others] = readdirSync(base).filter((name) => name.startsWith('real.db.corrupt-'));
      expect(others).toEqual([]);
      expect(readFileSync(join(base, setAside), 'utf8')).toBe('no database');
      expect(takeDbRecovery()).toContain(join(base, setAside));
      expect(readlinkSync(link)).toBe('../real.db');
      expect(readFileSync(join(base, 'real.db'), 'utf8')).toMatch(/^SQLite format 3/);
      for (const name of [setAside, `${setAside}-wal`, 'real.db', 'real.db-wal', 'real.db-shm', 'real.db-journal'])
        expect(isPrivate(join(base, name)), name).toBe(true);
      expect(isPrivate(`${link}.corrupt-2027-01-01T10-00-00-000Z`)).toBe(true);
      // Another link in that folder leads to nothing of quail's (`voice` can be one to a folder of models).
      mkdirSync(join(base, 'models'));
      symlinkSync('../models', join(base, 'data', 'voice'));
      expect(isPrivate(join(base, 'models'))).toBe(false);
    } finally {
      closeDb();
    }
  });

  it('sets the log of such a database aside with it, which is there while another quail has it open', () => {
    const base = realTempDir('set-aside-log');
    const file = join(base, 'real.db');
    symlinkSync(file, join(base, 'quail.db'));
    const other = new DatabaseSync(file);
    try {
      other.exec('PRAGMA journal_mode = WAL; CREATE TABLE a (b); PRAGMA wal_checkpoint(TRUNCATE)');
      // The first page without its type, which SQLite calls malformed.
      const damaged = readFileSync(file);
      damaged.fill(0xff, 100, 112);
      writeFileSync(file, damaged);
      getDb(join(base, 'quail.db'));
      const names = readdirSync(base).filter((name) => name.startsWith('real.db.corrupt-'));
      expect(names.map((name) => /Z(.*)$/.exec(name)?.[1])).toEqual(['', '-shm', '-wal']);
    } finally {
      closeDb();
      takeDbRecovery();
      closeDb();
      other.close();
    }
  });

  it('names a database by the real path of its folder: the same through a link, and before the folder is made', () => {
    const base = realTempDir('db-name');
    symlinkSync(join(base, 'data'), join(base, 'link'));
    vi.stubEnv('QUAIL_DB', join(base, 'data', 'quail.db'));
    const name = paths.dbName();
    expect(name).toMatch(/^[0-9a-f]{8}$/);
    mkdirSync(join(base, 'data'));
    expect(paths.dbName()).toBe(name);
    vi.stubEnv('QUAIL_DB', join(base, 'link', 'quail.db'));
    expect(paths.dbName()).toBe(name);
    vi.stubEnv('QUAIL_DB', join(base, 'other', 'quail.db'));
    const other = paths.dbName();
    expect(other).not.toBe(name);
    symlinkSync(base, join(base, 'top'));
    vi.stubEnv('QUAIL_DB', join(base, 'top', 'other', 'quail.db'));
    expect(paths.dbName()).toBe(other);
    // The name is in the names of files that stay, so how it is made can't change.
    vi.stubEnv('QUAIL_DB', '/nowhere/quail/quail.db');
    expect(paths.dbName()).toBe(createHash('sha256').update('/nowhere/quail').digest('hex').slice(0, 8));
  });

  it('loads config.toml and persona.md from the config directory set after import', () => {
    const dir = mkdtempSync(join(tmpdir(), 'quail-paths-'));
    vi.stubEnv('QUAIL_CONFIG_DIR', dir);
    writeFileSync(join(dir, 'config.toml'), 'maxSteps = 7\n');
    writeFileSync(join(dir, 'persona.md'), 'be brief\n');
    expect(loadConfig().maxSteps).toBe(7);
    expect(readPersona()).toBe('be brief');
    const other = mkdtempSync(join(tmpdir(), 'quail-paths-'));
    vi.stubEnv('QUAIL_CONFIG_DIR', other);
    expect(ensureConfigFile()).toBe(join(other, 'config.toml'));
  });
});
