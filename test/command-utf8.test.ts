import { afterEach, describe, expect, it } from 'vitest';
import { runShell } from '../src/settings';
import { killJobsIn, runCommandTool, runningJobs, startJob } from '../src/tools/shell';
import { realTempDir, toolCtx } from './helpers';

/**
 * Output arrives in chunks of the pipe's size, and a chunk can end inside a multi-byte character (#188). Decoding
 * each chunk on its own turned both halves into U+FFFD; the leading `a` here puts every 64 kB boundary inside an é.
 */
const COUNT = 200_000;
const PRINT = `"${process.execPath}" -e "process.stdout.write('a' + 'é'.repeat(${COUNT}))"`;
const EXPECTED = `a${'é'.repeat(COUNT)}`;

const dirs: string[] = [];
const project = () => {
  const dir = realTempDir('utf8');
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) killJobsIn(dir);
});

describe('command output is decoded as one UTF-8 stream', () => {
  it('keeps characters whole in a foreground command', async () => {
    const r = (await runCommandTool.run({ command: PRINT } as never, toolCtx(project()) as never)) as {
      output: string;
    };
    expect(r.output).not.toContain('�');
    expect(r.output).toBe(`${EXPECTED}\n[exit 0]`);
  });

  it('keeps characters whole in a background job', async () => {
    const job = startJob(PRINT, project(), false);
    for (let i = 0; i < 250 && runningJobs().includes(job); i++) await new Promise((r) => setTimeout(r, 20));
    expect(job.out).not.toContain('�');
    expect(job.out).toBe(EXPECTED);
  });

  it('keeps characters whole in a check or hook', async () => {
    const r = await runShell(PRINT, { cwd: project() });
    expect(r.stdout).not.toContain('�');
    expect(r.stdout).toBe(EXPECTED);
  });

  it('still shows bytes that are not UTF-8 as replacement characters', async () => {
    const command = `"${process.execPath}" -e "process.stdout.write(Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]))"`;
    const r = (await runCommandTool.run({ command } as never, toolCtx(project()) as never)) as { output: string };
    expect(r.output).toBe('caf�\n[exit 0]');
  });
});
