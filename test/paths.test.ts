import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ensureConfigFile, loadConfig, readPersona } from '../src/config';
import * as paths from '../src/paths';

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
