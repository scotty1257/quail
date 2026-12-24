import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Checkpoints } from '../src/git/checkpoints';
import { tempDir } from './helpers';

/**
 * Snapshots and rewinds run in quail's own process, so work that grows with the square of the number of files freezes
 * it: 6,000 accented names took the first snapshot 25 s, and 6,000 files generated again took a rewind 28 s (#363).
 * The work is counted here, not timed: each listing of a folder, each name read from one, and each comparison of two
 * names, which normalizes them.
 */

const { listed, namesRead } = vi.hoisted(() => ({ listed: [] as string[], namesRead: new Map<string, number>() }));
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const count = (dir: string, names: number) => namesRead.set(dir, (namesRead.get(dir) ?? 0) + names);
  const readdirSync = (...args: Parameters<typeof actual.readdirSync>) => {
    listed.push(String(args[0]));
    const names = actual.readdirSync(...args);
    count(String(args[0]), names.length);
    return names;
  };
  const opendirSync = (...args: Parameters<typeof actual.opendirSync>) => {
    const dir = actual.opendirSync(...args);
    const readSync = dir.readSync.bind(dir);
    dir.readSync = () => {
      count(String(args[0]), 1);
      return readSync();
    };
    return dir;
  };
  return { ...actual, readdirSync, opendirSync };
});

vi.setConfig({ testTimeout: 30_000 });

const FILES = 300;
/** As in src/git/checkpoints.ts: how many ignored files and folders are looked at before each tool call. */
const MAX_HIDDEN_SEEN = 2000;

/** What `f` did: how often it listed the folder `dir`, and how many names it normalized. */
async function counted(dir: string, f: () => Promise<unknown>) {
  listed.length = 0;
  const normalize = vi.spyOn(String.prototype, 'normalize');
  await f();
  return { listings: listed.filter((path) => path === dir).length, names: normalize.mock.calls.length };
}

/** Quail's one tool call. */
async function toolCall(cps: Checkpoints, run: () => void) {
  const before = await cps.beginTool();
  run();
  await cps.endTool(before);
}

describe('checkpoints of a folder with many files', () => {
  afterEach(() => vi.restoreAllMocks());

  for (const [form, letter] of [
    ['one character', '\u00e9'],
    ['two characters', 'e\u0301'],
  ])
    it(`lists it once for a snapshot of accented names, the accent being ${form}`, async () => {
      const cwd = tempDir('many-accents');
      mkdirSync(join(cwd, 'photos'));
      for (let i = 0; i < FILES; i++) writeFileSync(join(cwd, 'photos', `${letter}t${i}.txt`), `${i}`);
      const cps = new Checkpoints(cwd);
      const work = await counted(join(cwd, 'photos'), () => cps.snapshot('t', 0));
      expect(cps.list).toHaveLength(1);
      expect(work.listings).toBeLessThanOrEqual(1);
      expect(work.names).toBeLessThan(FILES * 40);
    });

  it('lists it a few times for a rewind over files generated again, and does not compare each with each', async () => {
    const cwd = tempDir('many-again');
    mkdirSync(join(cwd, 'gen'));
    for (let i = 0; i < FILES; i++) writeFileSync(join(cwd, 'gen', `g${i}`), `old ${i}`);
    const cps = new Checkpoints(cwd);
    const cp = (await cps.snapshot('t', 0))!;
    await toolCall(cps, () => {
      rmSync(join(cwd, 'gen'), { recursive: true });
      writeFileSync(join(cwd, '.gitignore'), 'gen/\n');
    });
    mkdirSync(join(cwd, 'gen'));
    for (let i = 0; i < FILES; i++) writeFileSync(join(cwd, 'gen', `g${i}`), `new ${i}`);
    await cps.settle();
    let conflicts: string[] = [];
    const plan = await counted(join(cwd, 'gen'), async () => {
      conflicts = (await cps.planRestore(cp)).conflicts;
    });
    expect(conflicts).toHaveLength(FILES);
    expect(plan.listings).toBeLessThanOrEqual(1);
    expect(plan.names).toBeLessThan(FILES * 40);
    vi.restoreAllMocks();
    const restore = await counted(join(cwd, 'gen'), () => cps.restore(cp, { keep: conflicts }));
    expect(restore.listings).toBeLessThanOrEqual(1);
    expect(restore.names).toBeLessThan(FILES * 40);
    expect(readFileSync(join(cwd, 'gen', 'g7'), 'utf8')).toBe('new 7');
    expect(existsSync(join(cwd, '.gitignore'))).toBe(false);
  });

  it('reads only the first names of a folder full of ignored files before a tool call', async () => {
    const cwd = tempDir('many-ignored');
    mkdirSync(join(cwd, 'data'));
    for (let i = 0; i < 2 * MAX_HIDDEN_SEEN; i++) writeFileSync(join(cwd, 'data', `d${i}`), '');
    writeFileSync(join(cwd, '.gitignore'), 'data/\n');
    const cps = new Checkpoints(cwd);
    expect(await cps.snapshot('t', 0)).toBeDefined();
    namesRead.clear();
    await cps.beginTool();
    expect(namesRead.get(join(cwd, 'data'))).toBeLessThanOrEqual(MAX_HIDDEN_SEEN + 1);
  });
});
