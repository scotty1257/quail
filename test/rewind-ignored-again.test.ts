import { execFileSync } from 'node:child_process';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { Checkpoints } from '../src/git/checkpoints';
import { tempDir } from './helpers';

// Each test runs git many times: see test/rewind-conflict.test.ts.
vi.setConfig({ testTimeout: 30_000 });

const MINE = 'my own keys\n';

/** A project with a tracked config.json, in the owner's git repository or in none, at the start of a turn. */
async function project(inGit: boolean) {
  const cwd = tempDir('rewind-ignored-again');
  const write = (file: string, text: string) => writeFileSync(join(cwd, file), text);
  write('a.txt', 'a0\n');
  write('config.json', 'old\n');
  if (inGit) {
    const git = (...args: string[]) =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd });
    git('init', '-q');
    git('add', '.');
    git('commit', '-qm', 'first');
  }
  const cps = new Checkpoints(cwd);
  const cp = (await cps.snapshot('turn', 0))!;
  const quail = async (change: () => void) => {
    const mark = await cps.beginTool();
    change();
    await cps.endTool(mark);
  };
  const drop = () => {
    rmSync(join(cwd, 'config.json'));
    write('.gitignore', 'config.json\n');
  };
  return { cwd, cps, cp, write, quail, drop };
}

/** What a rewind asks about, and what config.json says after one that keeps all of that. */
async function rewound({ cwd, cps, cp }: Awaited<ReturnType<typeof project>>) {
  const { conflicts } = await cps.planRestore(cp);
  await cps.restore(cp, { keep: conflicts });
  return { conflicts, config: readFileSync(join(cwd, 'config.json'), 'utf8') };
}

describe.each([
  ['a folder without git', false],
  ['a git repository', true],
])('a tracked file that was deleted, then ignored and made again by the owner, in %s', (_where, inGit) => {
  it.each(['during the turn', 'after it'])('is asked about when quail deleted and ignored it (%s)', async (when) => {
    const p = await project(inGit);
    await p.quail(p.drop);
    if (when === 'after it') await p.cps.settle();
    p.write('config.json', MINE);
    if (when === 'during the turn') await p.cps.settle();
    const { conflicts, config } = await rewound(p);
    expect(config).toBe(MINE);
    expect(conflicts).toContain('config.json');
  });

  it.each(['during the turn', 'after it'])('is asked about when the owner did all of it (%s)', async (when) => {
    const p = await project(inGit);
    await p.quail(() => p.write('a.txt', 'a1\n'));
    if (when === 'after it') await p.cps.settle();
    p.drop();
    p.write('config.json', MINE);
    if (when === 'during the turn') await p.cps.settle();
    const { conflicts, config } = await rewound(p);
    expect(config).toBe(MINE);
    expect(conflicts).toContain('config.json');
  });
});
