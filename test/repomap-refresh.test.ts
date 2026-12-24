import { mkdirSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildRepoIndex, prepareRepoIndex } from '../src/repo/repomap';
import { tempDir } from './helpers';

/** A temp project of `count` files, `f0.ts` with `function in0()` and so on. */
function project(count: number): string {
  const cwd = tempDir('map-refresh');
  for (let i = 0; i < count; i++) writeFileSync(join(cwd, `f${i}.ts`), `export function in${i}() {}\n`);
  return cwd;
}

/** The index was built once per folder and kept for the life of the process (#368). */
describe('the repo index after files change', () => {
  it('parses only the files that changed, and reads the same as an index built from nothing', async () => {
    const cwd = project(4);
    const first = (await prepareRepoIndex(cwd))!;
    expect(await prepareRepoIndex(cwd)).toBe(first);

    // The same size and the old time, as a tool that restores times leaves it.
    const { atime, mtime } = statSync(join(cwd, 'f1.ts'));
    writeFileSync(join(cwd, 'f1.ts'), 'export function on1() {}\n');
    utimesSync(join(cwd, 'f1.ts'), atime, mtime);
    unlinkSync(join(cwd, 'f2.ts'));
    mkdirSync(join(cwd, 'src'));
    writeFileSync(join(cwd, 'src', 'g.ts'), 'export function added() { on1(); }\n');
    const second = (await prepareRepoIndex(cwd))!;
    expect([...second.defs.keys()].sort()).toEqual(['added', 'in0', 'in3', 'on1']);
    expect(second.parsed.get('f0.ts')).toBe(first.parsed.get('f0.ts'));
    expect(second.map).toBe((await buildRepoIndex(cwd, ['f0.ts', 'f1.ts', 'f3.ts', 'src/g.ts']))!.map);
  });

  it('gives a call that comes while an index is being built one that starts after it', async () => {
    const cwd = project(3);
    const listings: number[] = [];
    const files = () => {
      listings.push(listings.length);
      return ['f0.ts', 'f1.ts', 'f2.ts', 'late.ts'];
    };
    const running = prepareRepoIndex(cwd, files);
    await Promise.resolve();
    await Promise.resolve();
    expect(listings).toHaveLength(1);
    writeFileSync(join(cwd, 'late.ts'), 'export function late() {}\n');
    const [a, b] = await Promise.all([prepareRepoIndex(cwd, files), prepareRepoIndex(cwd, files)]);
    expect(a?.defs.has('late')).toBe(true);
    expect(b).toBe(a);
    expect(listings).toHaveLength(2);
    await running;
  });

  it('keeps the last index when the files cannot be listed', async () => {
    const cwd = project(1);
    const first = await prepareRepoIndex(cwd);
    expect(await prepareRepoIndex(cwd, () => undefined)).toBe(first);
  });

  it('lets the rest of the process run while it parses', async () => {
    const cwd = tempDir('map-refresh');
    const body = Array.from({ length: 400 }, (_, i) => `export function g${i}(a: number) { return a + ${i}; }`).join(
      '\n',
    );
    const files = Array.from({ length: 40 }, (_, i) => `f${i}.ts`);
    for (const f of files) writeFileSync(join(cwd, f), body);
    let turns = 0;
    let done = false;
    const tick = () => {
      turns++;
      if (!done) setImmediate(tick);
    };
    setImmediate(tick);
    await buildRepoIndex(cwd, files);
    done = true;
    expect(turns).toBeGreaterThan(2);
  });
});
