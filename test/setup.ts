import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Runs before every test file: a fresh temp HOME with quail's config and data directories inside it, so no test can
 * read or write the developer's real ~/.config/quail or ~/.local/share/quail, or pick up their config.toml and keys.
 * Plain assignments, not vi.stubEnv, so a test's vi.unstubAllEnvs() comes back to these values, not the real ones.
 * QUAIL_DB and QUAIL_PROFILES_DIR are cleared so a value exported in the developer's shell can't leak in.
 */
const home = mkdtempSync(join(tmpdir(), 'quail-test-home-'));
const config = join(home, '.config');
const data = join(home, '.local', 'share');
mkdirSync(config, { recursive: true });
mkdirSync(data, { recursive: true });

process.env.HOME = home;
process.env.XDG_CONFIG_HOME = config;
process.env.XDG_DATA_HOME = data;
process.env.QUAIL_CONFIG_DIR = join(config, 'quail');
process.env.QUAIL_DATA_DIR = join(data, 'quail');
delete process.env.QUAIL_DB;
delete process.env.QUAIL_PROFILES_DIR;
