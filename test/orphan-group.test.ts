import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEFAULTS } from '../src/config';
import { killJobsIn, runCommandTool, runningJobs } from '../src/tools/shell';

const ctx = (cwd: string) => ({ cwd, config: structuredClone(DEFAULTS), signal: new AbortController().signal });
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const gone = async (pid: number) => {
  for (let i = 0; i < 40 && alive(pid); i++) await new Promise((r) => setTimeout(r, 50));
  return !alive(pid);
};

describe('a process a command leaves behind with & (#109)', () => {
  it('is stopped when the command ends, and the result says so', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'quail-orphan-'));
    const r = (await runCommandTool.run(
      { command: 'sleep 30 > /dev/null 2>&1 &\necho pid=$!' } as never,
      ctx(cwd) as never,
    )) as { output: string };
    const pid = Number(/pid=(\d+)/.exec(r.output)?.[1]);
    expect(pid).toBeGreaterThan(0);
    expect(await gone(pid)).toBe(true);
    expect(r.output).toMatch(/stopped .*left running.*background/i);
  });

  it('is left alone for a command run with background=true', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'quail-orphan-bg-'));
    await runCommandTool.run({ command: 'sleep 30', background: true } as never, ctx(cwd) as never);
    await new Promise((res) => setTimeout(res, 300));
    const job = runningJobs().find((j) => j.cwd === cwd);
    expect(job?.pid && alive(job.pid)).toBe(true);
    killJobsIn(cwd);
    // run_command itself waits 3 s before it leaves a command in the background.
  }, 15_000);
});
