import { afterEach, describe, expect, it } from 'vitest';
import { runShell } from '../src/settings';
import { truncate } from '../src/tools/registry';
import { killJobsIn, runCommandTool, runningJobs, startJob } from '../src/tools/shell';
import { headText, normalizeText, tailText, wellFormed } from '../src/util/text';
import { realTempDir, toolCtx } from './helpers';

/**
 * A cut by UTF-16 unit can land between the two halves of an emoji and leave one of them (#195). Each place that
 * shortens output must cut between characters; `wellFormed(s) === s` says no half is left.
 */
const PARTY = '🎉';
const [HIGH, LOW] = [PARTY[0], PARTY[1]];

describe('headText and tailText', () => {
  it('cut between characters, never inside a pair', () => {
    expect(headText(`ab${PARTY}cd`, 3)).toBe('ab');
    expect(headText(`ab${PARTY}cd`, 4)).toBe(`ab${PARTY}`);
    expect(tailText(`ab${PARTY}cd`, 3)).toBe('cd');
    expect(tailText(`ab${PARTY}cd`, 4)).toBe(`${PARTY}cd`);
  });

  it('return short text as it is, and leave a half that was already alone', () => {
    expect(headText('abc', 10)).toBe('abc');
    expect(tailText('abc', 10)).toBe('abc');
    expect(tailText(`a${LOW}bc`, 3)).toBe(`${LOW}bc`);
    expect(headText(`ab${HIGH}c`, 3)).toBe(`ab${HIGH}`);
  });
});

describe('wellFormed', () => {
  it('replaces half a pair and keeps whole characters', () => {
    expect(wellFormed(`a${PARTY}b`)).toBe(`a${PARTY}b`);
    expect(wellFormed(`${LOW}a${PARTY}b${HIGH}`)).toBe(`�a${PARTY}b�`);
    expect(wellFormed(`${HIGH}${HIGH}${LOW}`)).toBe(`�${PARTY}`);
  });

  it('is applied to text entering the history', () => {
    expect(normalizeText(`${LOW} ok ${PARTY}`)).toBe(`� ok ${PARTY}`);
  });
});

describe('cuts in long output', () => {
  const dirs: string[] = [];
  const project = () => {
    const dir = realTempDir('cuts');
    dirs.push(dir);
    return dir;
  };
  afterEach(() => {
    for (const dir of dirs.splice(0)) killJobsIn(dir);
  });
  /** A node command that writes `group` 10,000 times per write, `writes` times, a few milliseconds apart. */
  const print = (group: string, writes: number) =>
    `"${process.execPath}" -e "(async () => { const g = '${group}'.repeat(10000); for (let i = 0; i < ${writes}; i++) { process.stdout.write(g); await new Promise((r) => setTimeout(r, 3)); } })()"`;

  it('truncate keeps whole characters at both cuts', () => {
    const short = truncate(`a${PARTY.repeat(10_000)}`, 12_000);
    expect(short.length).toBeLessThan(12_200);
    expect(wellFormed(short)).toBe(short);
    const other = truncate(PARTY.repeat(10_000), 12_001);
    expect(wellFormed(other)).toBe(other);
  });

  // The last 400,000 units of text that ends on a whole group start on the second half of an emoji.
  it('a check or hook keeps whole characters', async () => {
    const r = await runShell(print(`x${PARTY}`, 15), { cwd: project() });
    expect(r.stdout.length).toBeGreaterThan(399_000);
    expect(r.stdout.length).toBeLessThanOrEqual(400_000);
    expect(wellFormed(r.stdout)).toBe(r.stdout);
  });

  it('a foreground command keeps whole characters past its 2,000,000-character cap', async () => {
    const r = (await runCommandTool.run({ command: print(`x${PARTY}`, 70) } as never, toolCtx(project()) as never)) as {
      output: string;
    };
    expect(r.output.length).toBeLessThan(2_100_000);
    expect(wellFormed(r.output)).toBe(r.output);
  });

  it('a background job keeps whole characters past its 400,000-character cap', async () => {
    const job = startJob(print(`${PARTY}x`, 15), project(), false);
    for (let i = 0; i < 250 && runningJobs().includes(job); i++) await new Promise((r) => setTimeout(r, 20));
    expect(job.out.length).toBeLessThanOrEqual(400_000);
    expect(wellFormed(job.out)).toBe(job.out);
  });
});
