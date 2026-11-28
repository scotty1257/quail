import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { vi } from 'vitest';
import { type Config, DEFAULTS } from '../src/config';

/**
 * Helpers that test files used to copy between each other. The global setup (test/setup.ts) already gives every file
 * a temp HOME; these are for a test that needs a folder or a home of its own.
 */

/** A fresh temp folder named `quail-<name>-…`. */
export const tempDir = (name: string) => mkdtempSync(join(tmpdir(), `quail-${name}-`));

/**
 * A fresh temp folder by its real path. macOS temp folders sit under /var, a symlink to /private/var, and the path
 * checks compare real paths, so a test that asserts on a path or a project root needs this form.
 */
export const realTempDir = (name: string) => realpathSync(tempDir(name));

/** The context a tool's run() gets: a project folder, a copy of the default config and a signal nobody aborts. */
export const toolCtx = (cwd: string, config: Config = structuredClone(DEFAULTS)) => ({
  cwd,
  config,
  signal: new AbortController().signal,
});

/** Make `home` the home folder, with quail's config directory inside it (undo with vi.unstubAllEnvs). */
export function stubHome(home: string) {
  vi.stubEnv('HOME', home);
  vi.stubEnv('QUAIL_CONFIG_DIR', join(home, '.config', 'quail'));
}
