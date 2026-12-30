import { type ChildProcessWithoutNullStreams, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync, statSync, symlinkSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { build } from 'esbuild';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { keeperLockPath } from '../src/keeper/lockpath';
import { stateDir } from '../src/paths';
import { canSandbox } from '../src/sandbox';
import { isLocked, takeLock } from '../src/store/oslock';
import { readFileTool } from '../src/tools/fs';
import { realTempDir, toolCtx } from './helpers';

/**
 * One keeper per database (I15), tried with the real lock and processes of their own: a quail that is killed can clean
 * nothing up, so what frees the lock then has to be macOS.
 */

const repo = resolve(import.meta.dirname, '..');
const bundle = join(realTempDir('keeper-lock-bundle'), 'quail.mjs');

/**
 * Another quail. `take`: tries to become the keeper; `look`: asks whether there is one; `release`: stops being it;
 * `start`: starts a program that outlives it, and says its process id.
 */
const OTHER_QUAIL = `
  import { spawn } from 'node:child_process';
  import { createInterface } from 'node:readline';
  import { keeperLockPath } from './src/keeper/lockpath';
  import { isLocked, takeLock } from './src/store/oslock';
  let lock;
  const answer = {
    take: () => String((lock = takeLock(keeperLockPath(), 0)) !== undefined),
    look: () => String(isLocked(keeperLockPath())),
    release: () => String(lock.release()),
    start: () => String(spawn('/bin/sleep', ['30'], { detached: true, stdio: 'inherit' }).pid),
  };
  createInterface({ input: process.stdin }).on('line', (line) => console.log(answer[line]()));
`;

beforeAll(async () => {
  await build({
    stdin: { contents: OTHER_QUAIL, resolveDir: repo, loader: 'ts' },
    outfile: bundle,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    logLevel: 'error',
  });
}, 60_000);

let started: ChildProcessWithoutNullStreams[] = [];

beforeEach(() => {
  vi.stubEnv('QUAIL_STATE_DIR', join(realTempDir('keeper-lock'), 'state'));
  vi.stubEnv('QUAIL_DB', join(realTempDir('keeper-lock-data'), 'quail.db'));
});
afterEach(() => {
  for (const child of started) child.kill('SIGKILL');
  started = [];
  vi.unstubAllEnvs();
});

/** Starts another quail on the same database, which ends with this process: its input closes then. */
function otherQuail() {
  const child = spawn(process.execPath, [bundle], { env: process.env as Record<string, string> });
  started.push(child);
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  return {
    async ask(what: 'take' | 'look' | 'release' | 'start'): Promise<string | undefined> {
      child.stdin.write(`${what}\n`);
      return (await lines.next()).value;
    },
    async kill() {
      child.kill('SIGKILL');
      await once(child, 'exit');
    },
  };
}

describe('the lock that says who the keeper is', () => {
  it('has one name for one database, in the folder of what runs now', () => {
    const path = keeperLockPath();
    expect(dirname(path)).toBe(stateDir());
    expect(path).toMatch(/\/keeper-[0-9a-f]{8}\.lock$/);
    const link = join(realTempDir('keeper-lock-link'), 'data');
    symlinkSync(dirname(process.env.QUAIL_DB ?? ''), link);
    vi.stubEnv('QUAIL_DB', join(link, 'quail.db'));
    expect(keeperLockPath()).toBe(path);
    vi.stubEnv('QUAIL_DB', join(realTempDir('keeper-lock-other'), 'quail.db'));
    expect(keeperLockPath()).not.toBe(path);
  });

  it('is held by one of two quails, and the other takes over at once when that one is killed', async () => {
    const first = otherQuail();
    const second = otherQuail();
    expect(await first.ask('look')).toBe('false');
    expect(await first.ask('take')).toBe('true');
    expect(await second.ask('look')).toBe('true');
    expect(await second.ask('take')).toBe('false');
    expect(isLocked(keeperLockPath())).toBe(true);
    await first.kill();
    expect(await second.ask('look')).toBe('false');
    expect(await second.ask('take')).toBe('true');
    expect(await otherQuail().ask('take')).toBe('false');
  });

  it('is free when its holder is killed, though a program that one started goes on', async () => {
    const [first, second] = [otherQuail(), otherQuail()];
    expect(await first.ask('take')).toBe('true');
    const program = Number(await first.ask('start'));
    try {
      await first.kill();
      expect(process.kill(program, 0)).toBe(true);
      expect(await second.ask('take')).toBe('true');
    } finally {
      process.kill(program);
    }
  });

  it('is free again once it is released', async () => {
    const other = otherQuail();
    expect(await other.ask('take')).toBe('true');
    expect(takeLock(keeperLockPath(), 0)).toBeUndefined();
    await other.ask('release');
    const lock = takeLock(keeperLockPath(), 0);
    expect(lock).toBeDefined();
    expect(await other.ask('take')).toBe('false');
    lock?.release();
  });

  // Quail.app's chats run in the process of its keeper. The kind of lock SQLite takes by itself is gone as soon as
  // anything in the process closes the file. Linux has no other kind, and no keeper.
  it.runIf(process.platform === 'darwin')(
    'stays held when a chat of the quail that has it reads the file',
    async () => {
      const path = keeperLockPath();
      const lock = takeLock(path, 0);
      const other = otherQuail();
      expect(await readFileTool.run({ path }, toolCtx(dirname(path)) as never)).toMatchObject({ summary: 'empty' });
      expect(await other.ask('take')).toBe('false');
      expect(await other.ask('look')).toBe('true');
      lock?.release();
      expect(await other.ask('take')).toBe('true');
    },
  );

  it('stays held when the process that has it looks at it, or tries to take it again', async () => {
    const path = keeperLockPath();
    const lock = takeLock(path, 0);
    expect(isLocked(path)).toBe(true);
    expect(takeLock(path, 0)).toBeUndefined();
    expect(await otherQuail().ask('take')).toBe('false');
    lock?.release();
    expect(isLocked(path)).toBe(false);
  });

  it('waits as long as it is told for one that is about to be released', async () => {
    const other = otherQuail();
    await other.ask('take');
    const began = Date.now();
    expect(takeLock(keeperLockPath(), 300)).toBeUndefined();
    expect(Date.now() - began).toBeGreaterThanOrEqual(250);
  });

  it('is an empty file for its owner alone, and looking makes none', () => {
    const path = keeperLockPath();
    expect(isLocked(path)).toBe(false);
    expect(existsSync(stateDir())).toBe(false);
    takeLock(path, 0)?.release();
    expect(statSync(path).size).toBe(0);
    expect(statSync(stateDir()).mode & 0o777).toBe(0o700);
  });

  it('is no answer when the file is there and is not a lock', () => {
    const path = keeperLockPath();
    takeLock(path, 0)?.release();
    const notALock = resolve(import.meta.dirname, 'keeper-lock.test.ts');
    expect(readFileSync(notALock, 'utf8')).toContain('is no answer');
    expect(() => isLocked(notALock)).toThrow(/not a database/);
    expect(() => takeLock(notALock, 0)).toThrow(/not a database/);
  });

  it.runIf(canSandbox)('can be seen by a process that may write nothing', async () => {
    const look = () =>
      spawnSync(
        '/usr/bin/sandbox-exec',
        ['-p', '(version 1)(allow default)(deny file-write*)', process.execPath, bundle],
        {
          input: 'look\n',
          encoding: 'utf8',
        },
      ).stdout.trim();
    const keeper = otherQuail();
    expect(await keeper.ask('take')).toBe('true');
    expect(look()).toBe('true');
    await keeper.kill();
    expect(look()).toBe('false');
  });
});
