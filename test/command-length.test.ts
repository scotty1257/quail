import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { classifyCommand } from '../src/tools/classify';

// The classifier runs before every command, on quail's only thread: a line it reads in quadratic time freezes quail
// (nested brackets of 100 KB took 9 s, and 40 `$'a'` in a row never finished).
const root = realpathSync(mkdtempSync(join(tmpdir(), 'quail-length-')));
const project = join(root, 'home/proj');

beforeAll(() => {
  mkdirSync(project, { recursive: true });
  vi.stubEnv('HOME', join(root, 'home'));
  vi.stubEnv('QUAIL_CONFIG_DIR', join(root, 'config'));
});
afterAll(() => {
  vi.unstubAllEnvs();
});

/**
 * The CPU time to classify a line once, in microseconds: the best of five tries of at least 5 ms each. This thread's
 * CPU time, not the clock's, so a busy Mac doesn't change it much.
 */
function cost(line: string, cwd?: string): number {
  const tries = Array.from({ length: 5 }, () => {
    const start = process.threadCpuUsage();
    let used = 0;
    let runs = 0;
    while (used < 5000) {
      classifyCommand(line, cwd);
      runs++;
      const { user, system } = process.threadCpuUsage(start);
      used = user + system;
    }
    return used / runs;
  });
  return Math.min(...tries);
}

/** How much longer a line four times as long takes: about 4 when the time grows with the line, 16 with its square. */
const once = (make: (n: number) => string, n: number, cwd?: string) => cost(make(4 * n), cwd) / cost(make(n), cwd);
const LINEAR = 9;

/** The growth, measured up to three times: on a Mac busy with other test runs one measurement in many reads too high. */
function growth(make: (n: number) => string, n: number, cwd?: string): number {
  let least = once(make, n, cwd);
  for (let again = 0; again < 2 && least >= LINEAR; again++) least = Math.min(least, once(make, n, cwd));
  return least;
}

const files = (n: number) => Array.from({ length: n }, (_, i) => `src/f${i}.ts`).join(' ');

describe('the time to classify a line grows with its length, not with its square', { timeout: 120_000 }, () => {
  it.each<[string, (n: number) => string, number]>([
    ['((', (n) => `ls ${'(('.repeat(n)}`, 5000],
    ['[', (n) => `ls ${'['.repeat(n)}`, 5000],
    ['a[', (n) => `ls ${'a['.repeat(n)}`, 5000],
    ['[[ a', (n) => `ls ${'[[ a '.repeat(n)}`, 5000],
    ['[[ a ]]', (n) => '[[ a ]]; '.repeat(n), 500],
    ["$'a' in a glob's qualifiers", (n) => `ls x(${"$'a'".repeat(n)})`, 6],
    ["$'a' in a group never closed", (n) => `ls x(${"$'a'".repeat(n)}`, 6], // the time doubled with each one
    ['quoted words', (n) => `ls ${`"a" 'b' `.repeat(n)}`, 2000],
    ['quotes in one word', (n) => `ls ${`"a"'b'`.repeat(n)}`, 2000],
    ['quotes never closed', (n) => `ls ${`"' `.repeat(n)}`, 1000],
  ])('%s', (_, make, n) => {
    expect(growth(make, n)).toBeLessThan(LINEAR);
  });

  // With a folder the words are looked up on disk too.
  it.each<[string, (n: number) => string, number]>([
    ["npx's options, when quail can't tell where its command starts", (n) => `npx ${'--x '.repeat(n)}`, 100],
    ['files after such an option', (n) => `npx --x eslint ${files(n)}`, 100],
    ['files', (n) => `touch ${files(n)}`, 100],
    ['files copied', (n) => `cp ${files(n)} dist`, 100],
    ['files edited in a folder a variable names', (n) => `sed -i s/a/b/ ${'"$D/a" '.repeat(n)}; ls ${files(n)}`, 50],
    ['files touched there', (n) => `touch ${'"$D/a" '.repeat(n)}; ls ${files(n)}`, 50],
  ])('%s', (_, make, n) => {
    expect(growth(make, n, project)).toBeLessThan(LINEAR);
  });
});
