import { execFile } from 'node:child_process';
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { build } from 'esbuild';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FakeOllama } from './fake-ollama';

const run = promisify(execFile);
const repo = resolve(import.meta.dirname, '..');
// In dist/ (ignored by git) so the bundle's imports resolve against the checkout's node_modules.
const bundle = join(repo, 'dist', `headless-test-${process.pid}.mjs`);
const fake = new FakeOllama();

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
  await fake.start();
}, 60_000);
afterAll(async () => {
  rmSync(bundle, { force: true });
  fake.close();
});

/** Run quail against the fake Ollama with only the variables below: nothing from the developer's shell. */
async function quail(home: string, cwd: string, args: string[]) {
  const env = {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_DATA_HOME: join(home, '.local', 'share'),
    QUAIL_CONFIG_DIR: join(home, '.config', 'quail'),
    QUAIL_DATA_DIR: join(home, '.local', 'share', 'quail'),
    OLLAMA_HOST: fake.host,
    NODE_ENV: 'production',
  };
  return run(process.execPath, [bundle, ...args], { cwd, env, timeout: 30_000 });
}

/** Run `quail -p` with the fake's small model. */
const headless = (home: string, cwd: string, prompt: string) => quail(home, cwd, ['-m', 'small', '-p', prompt]);

/** A fresh HOME and working directory. */
const dirs = () => ({
  home: mkdtempSync(join(tmpdir(), 'quail-headless-home-')),
  cwd: mkdtempSync(join(tmpdir(), 'quail-headless-cwd-')),
});

describe('quail -p', () => {
  it('tightens quail files an older version left readable by others', async () => {
    const home = mkdtempSync(join(tmpdir(), 'quail-headless-home-'));
    const cwd = mkdtempSync(join(tmpdir(), 'quail-headless-cwd-'));
    const data = join(home, '.local', 'share', 'quail');
    mkdirSync(data, { recursive: true });
    chmodSync(data, 0o755);
    writeFileSync(join(data, 'old-notes.json'), '{}');
    chmodSync(join(data, 'old-notes.json'), 0o644);
    fake.script = [{ content: 'hello there' }];

    const { stdout } = await headless(home, cwd, 'say hello');

    expect(stdout).toContain('hello there');
    expect(lstatSync(data).mode & 0o777).toBe(0o700);
    expect(lstatSync(join(data, 'old-notes.json')).mode & 0o777).toBe(0o600);
  }, 60_000);
});

describe('quail subcommands', () => {
  it('dispatches a subcommand with its words: memory add, then memory list', async () => {
    const { home, cwd } = dirs();
    expect((await quail(home, cwd, ['memory', 'add', 'likes', 'tea'])).stdout).toMatch(/Saved #\d+/);
    expect((await quail(home, cwd, ['memory'])).stdout).toContain('likes tea');
  }, 60_000);
});
