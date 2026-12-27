import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { decide } from '../src/settings';
import { classifyCommand, commandNetworkReason } from '../src/tools/classify';
import { parseShellLine } from '../src/tools/shellwords';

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
 * The CPU time to classify a line once, in microseconds: the best of five tries of at least 5 ms each. This process's
 * CPU time, not the clock's, so a busy Mac doesn't change it much. (Node 22.13 can't tell the time of one thread.)
 */
function cost(line: string, cwd?: string, judge: Judge = classifyCommand): number {
  const tries = Array.from({ length: 5 }, () => {
    const start = process.cpuUsage();
    let used = 0;
    let runs = 0;
    while (used < 5000) {
      judge(line, cwd);
      runs++;
      const { user, system } = process.cpuUsage(start);
      used = user + system;
    }
    return used / runs;
  });
  return Math.min(...tries);
}

type Judge = (line: string, cwd?: string) => unknown;

/** How much longer a line four times as long takes: about 4 when the time grows with the line, 16 with its square. */
const once = (make: (n: number) => string, n: number, cwd?: string, judge?: Judge) =>
  cost(make(4 * n), cwd, judge) / cost(make(n), cwd, judge);
const LINEAR = 9;

/** The growth, measured up to three times: on a Mac busy with other test runs one measurement in many reads too high. */
function growth(make: (n: number) => string, n: number, cwd?: string, judge?: Judge): number {
  let least = once(make, n, cwd, judge);
  for (let again = 0; again < 2 && least >= LINEAR; again++) least = Math.min(least, once(make, n, cwd, judge));
  return least;
}

/** A deny rule is matched against every way to read a line. */
const denyCurl = (line: string) =>
  decide({ allow: [], ask: [], deny: ['run_command(curl*)'] }, 'run_command', { command: line }, project);

/** How many words quail lists for a line, over all the ways to read its commands. */
const wordsListed = (line: string) => parseShellLine(line).commands.reduce((n, { argv }) => n + argv.length, 0);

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
    ['programs that can start quail', (n) => `${'node /x/npx '.repeat(n)} schedule x`, 500],
    ['quail named again and again', (n) => `${'quail '.repeat(n)} x`, 500],
    ['schedule with options', (n) => `npm run dev ${'schedule -x '.repeat(n)} x`, 500],
    // `x` is a program quail doesn't know: what `ls` is given is set aside before the text is read for schedules.
    ['values in brackets', (n) => `ls ${'(a='.repeat(n)}`, 5000],
    ['the variable that makes an app node', (n) => `x ${'ELECTRON_RUN_AS_NODE='.repeat(n)}`, 1000],
    ["an app's program", (n) => `x ${'.app/Contents/MacOS/'.repeat(n)}`, 1000],
    ['quotes that open and never close', (n) => `x ${`"a 'b `.repeat(n)} schedule`, 1000],
    ['prose about schedules', (n) => `x ${'the schedule run works '.repeat(n)}`, 500],
    ['schedule with options and their values', (n) => `x ${'schedule -x y '.repeat(n)}`, 500],
    ['actions that are values of options', (n) => `x schedule ${'-x "add" '.repeat(n)}`, 500],
    ['empty lines before schedule', (n) => `ls${'\n'.repeat(n)} schedule`, 1000],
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

// After an option quail doesn't know, a wrapper's command could start at any word, so each word on starts a way to read
// the line: 12,000 characters took 5 s and 770 MB, and with a deny rule 40,000 ran out of memory (#505).
describe('the ways to read a line do not outgrow it', { timeout: 120_000 }, () => {
  const LISTS: [string, (n: number) => string][] = [
    ['words after an unknown option', (n) => `npx --x ${'w '.repeat(n)}`],
    ['words after a cluster of options', (n) => `env -iu X ${'w '.repeat(n)}`],
    ['the wrapper again and again', (n) => 'npx --x '.repeat(n)],
    ['wrappers in wrappers', (n) => `${'nohup '.repeat(n)} ls`],
    ['many such commands', (n) => 'npx --x a b c d e f g h; '.repeat(n)],
    ['a wrapper that hands its words to a shell', (n) => `watch --x ${'w '.repeat(n)}`],
    ['that one inside itself', (n) => 'parallel --x a b c '.repeat(n)],
    ['assignments', (n) => 'A=1 '.repeat(n)],
  ];

  it.each(LISTS)('%s: words', (_, make) => {
    // On the old reader 1,000 words made half a million; more would take the test's memory.
    for (const n of [250, 1000]) expect(wordsListed(make(n))).toBeLessThan(120_000 + 40 * make(n).length);
  });

  it.each(LISTS)('%s: time, with a deny rule', (_, make) => {
    expect(growth(make, 1000, project, denyCurl)).toBeLessThan(LINEAR);
    expect(growth(make, 1000, project)).toBeLessThan(LINEAR);
  });

  it('asks when there are too many to list, and reads an ordinary list whole', () => {
    expect(denyCurl(`npx --x ${files(3000)}`)).toBe('ask'); // curl could be among what is not listed
    expect(commandNetworkReason(`env -iu X ${files(3000)} curl http://x.y`)).toBeDefined();
    expect(classifyCommand(`npx --x ${files(200)}`, project).danger).toBeUndefined();
    expect(classifyCommand(`npx --x ${files(200)} find src -delete`, project).danger).toBe('recursive/forced delete');
    expect(classifyCommand(`npx --x ${files(3000)}`, project).danger).toMatch(/in too many ways/);
    expect(parseShellLine(`nohup touch ${files(20_000)}`).tooDeep).toBe(false); // no option hides where it starts
  });
});
