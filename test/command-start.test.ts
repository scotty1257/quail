import type * as childProcess from 'node:child_process';
import { expect, it, vi } from 'vitest';
import { runShell } from '../src/settings';
import { tempDir } from './helpers';
import { canStartSandbox } from './own-sandbox';

/* A command on a computer that can start no more processes: here, for the shell that starts the command alone. */
vi.mock('node:child_process', async (original) => {
  const real = await original<typeof childProcess>();
  const spawn = (bin: string, args: string[], o: childProcess.SpawnOptions) =>
    real.spawn('/bin/sh', ['-c', 'ulimit -u 1; exec "$@"', 'sh', bin, ...args], o);
  return { ...real, spawn };
});

// Only on the Mac: the bash of Linux tries again for 15 seconds, and root there has no such limit.
it.runIf(canStartSandbox)('is not run without a guard, and says why in words of quail’s own, not bash’s', async () => {
  const r = await runShell('echo ran', { cwd: tempDir('no-processes') });
  expect(r.code).not.toBe(0);
  expect(r.stdout).toBe('');
  expect(r.stderr).toBe(
    'quail: the command was not started, because the computer can start no more processes. Quit something and try again.\n',
  );
});
