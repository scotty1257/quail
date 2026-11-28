import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULTS } from '../src/config';
import { KILL_GRACE_MS } from '../src/sandbox';
import { killAllJobs, killJob, runCommandTool, startJob } from '../src/tools/shell';

// A command that ignores SIGTERM, as does the sleep it starts (an ignored signal stays ignored across exec). It
// writes its process group id (the shell is the group leader, so its pid) where the test can find it.
const STUBBORN = 'trap "" TERM; echo $$ > pgid; sleep 30';

const dir = () => mkdtempSync(join(tmpdir(), 'quail-kill-'));
const ctx = (cwd: string, signal = new AbortController().signal) => ({
  cwd,
  config: structuredClone(DEFAULTS),
  signal,
});

async function until(check: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return check();
}

const groupAlive = (pgid: number) => {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch {
    return false;
  }
};

const readPgid = async (cwd: string) => {
  const file = join(cwd, 'pgid');
  await until(() => existsSync(file) && readFileSync(file, 'utf8').trim() !== '', 3000);
  return Number(readFileSync(file, 'utf8').trim());
};

const timers = () => process.getActiveResourcesInfo().filter((r) => r === 'Timeout').length;

beforeEach(() => vi.stubEnv('SHELL', '/bin/sh'));
afterEach(() => vi.unstubAllEnvs());

describe('stopping a command that ignores SIGTERM', () => {
  it('kills a timed-out run_command with SIGKILL after the grace period', async () => {
    const cwd = dir();
    const started = Date.now();
    const pending = runCommandTool.run({ command: STUBBORN, timeout_sec: 0.3 } as never, ctx(cwd) as never);
    const pgid = await readPgid(cwd);
    const result = (await pending) as { output: string; isError?: boolean };
    expect(result.isError).toBe(true);
    expect(result.output).toContain('timed out');
    expect(Date.now() - started).toBeLessThan(KILL_GRACE_MS + 2500);
    expect(await until(() => !groupAlive(pgid), 1000)).toBe(true);
  }, 10_000);

  it('kills an interrupted run_command the same way', async () => {
    const cwd = dir();
    const abort = new AbortController();
    const pending = runCommandTool.run({ command: STUBBORN } as never, ctx(cwd, abort.signal) as never);
    const pgid = await readPgid(cwd);
    abort.abort();
    const result = (await pending) as { output: string };
    expect(result.output).toContain('interrupted');
    expect(await until(() => !groupAlive(pgid), 1000)).toBe(true);
  }, 10_000);

  it('kills a background job stopped with killJob, without a timer holding quail open', async () => {
    const cwd = dir();
    const job = startJob(STUBBORN, cwd, false);
    const pgid = await readPgid(cwd);
    const before = timers();
    expect(killJob(job.id)).toBe(true);
    expect(timers()).toBe(before);
    expect(await until(() => job.exitCode !== undefined, KILL_GRACE_MS + 2000)).toBe(true);
    expect(await until(() => !groupAlive(pgid), 1000)).toBe(true);
  }, 10_000);

  it('kills background jobs when quail exits, even though its timers never fire then', async () => {
    const cwd = dir();
    const job = startJob(STUBBORN, cwd, false);
    const pgid = await readPgid(cwd);
    // On exit quail's timers never fire, so here they don't either: the SIGKILL must come from outside the process.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      killAllJobs();
      const end = Date.now() + KILL_GRACE_MS + 2000;
      while (groupAlive(pgid) && Date.now() < end) await new Promise((r) => setImmediate(r));
      expect(groupAlive(pgid)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
    expect(await until(() => job.exitCode !== undefined, 1000)).toBe(true);
  }, 10_000);
});
