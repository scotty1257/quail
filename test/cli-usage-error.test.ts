import { spawnSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { build } from 'esbuild';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { tempDir } from './helpers';

const repo = resolve(import.meta.dirname, '..');
// In dist/ (ignored by git) so the bundle's imports resolve against node_modules, as headless.test.ts does.
const bundle = join(repo, 'dist', `usage-error-${process.pid}.mjs`);

beforeAll(async () => {
  await build({
    entryPoints: [join(repo, 'src', 'cli.tsx')],
    outfile: bundle,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    packages: 'external',
    jsx: 'automatic',
    logLevel: 'error',
  });
}, 60_000);
afterAll(() => rmSync(bundle, { force: true }));

function quail(...args: string[]) {
  const home = tempDir('usage');
  return spawnSync(process.execPath, [bundle, ...args], {
    cwd: home,
    encoding: 'utf8',
    // A command that should have been refused may run instead, and a server would run for ever.
    timeout: 10_000,
    env: { PATH: process.env.PATH ?? '', HOME: home },
  });
}

describe('a command line quail cannot read', () => {
  it.each([
    [['sessions', '--limit', '5'], '--limit'],
    [['--foo'], '--foo'],
    [['ask', 'what', 'does', 'git', 'push', '--force', 'do'], '--force'],
  ])('%j names the flag in a sentence and exits 1, without a stack trace', (args, flag) => {
    const r = quail(...args);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(`Unknown option ${flag}`);
    expect(r.stderr).toContain('quail --help');
    expect(r.stderr).not.toMatch(/\n\s+at /);
    expect(r.stderr).not.toContain('TypeError');
  });

  it('says a flag with no value needs one', () => {
    const r = quail('-m');
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/needs a value/);
    expect(r.stderr).not.toMatch(/\n\s+at /);
  });
});

describe('a flag the subcommand does not read', () => {
  it('is refused by name, with the ones it takes, before anything starts', () => {
    const r = quail('serve', '--port', '0', '--host', '0.0.0.0');
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("quail serve doesn't take --host. It takes --auto, --port, --token.");
    expect(r.stdout).toBe('');
  });
});

describe('two flags that contradict each other', () => {
  it('are refused by name, before anything starts', () => {
    const r = quail('--think', '--no-think', '-p', 'hi');
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('--think and --no-think contradict each other. Give one of them.');
    expect(r.stdout).toBe('');
  });
});
