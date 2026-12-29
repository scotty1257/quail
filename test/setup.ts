import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach } from 'vitest';
import { refuseRealMac, takeMacCalls } from './real-mac';
import { refuseRealSockets, refusingRealServers, takeRefusals } from './real-servers';

/**
 * Runs before every test file: a fresh temp HOME with quail's config and data directories inside it, so no test can
 * read or write the developer's real ~/.config/quail or ~/.local/share/quail, or pick up their config.toml and keys.
 * Plain assignments, not vi.stubEnv, so a test's vi.unstubAllEnvs() comes back to these values, not the real ones.
 * QUAIL_DB, QUAIL_MONEY_DB, QUAIL_PROFILES_DIR and QUAIL_VOICE_DIR are cleared so a value exported in the
 * developer's shell can't leak in.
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
// No test builds the real Swift screen helper (seconds of swiftc per test file): a test that wants one stubs this.
process.env.QUAIL_SCREEN_HELPER = join(home, 'no-screen-helper');
// No test starts the real `ollama serve`: a fake server that goes away mid-turn would otherwise leave a detached one
// running on its port long after the run.
process.env.QUAIL_OLLAMA_BIN = join(home, 'no-ollama');
// No test makes a schedule in the developer's launchd or shows a notification: one that tries fails.
refuseRealMac(home);
delete process.env.QUAIL_DB;
delete process.env.QUAIL_MONEY_DB;
delete process.env.QUAIL_PROFILES_DIR;
delete process.env.QUAIL_VOICE_DIR;

// No test asks the developer's own model servers, or a hosted one, for anything. quail catches some of these errors (a
// server that doesn't answer is a normal thing to meet), so the test that asked fails here, whatever came of it.
globalThis.fetch = refusingRealServers(globalThis.fetch);
refuseRealSockets();
const failOnRefusals = () => {
  const refusals = [...takeRefusals(), ...takeMacCalls()];
  if (refusals.length) throw new Error([...new Set(refusals)].join('\n'));
};
afterEach(failOnRefusals);
afterAll(failOnRefusals); // asked after the last test had ended
