import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, expect, it } from 'vitest';
import { tempDir } from './helpers';
import { isRunInSandbox } from './own-sandbox';

const started: ChildProcess[] = [];
afterEach(() => {
  for (const child of started.splice(0)) child.kill('SIGKILL');
});

/** A Node process that runs `code`, with endIfStuck and open there for it. */
function run(code: string, env: NodeJS.ProcessEnv = process.env) {
  const imports = `
    import { open } from 'node:fs/promises';
    import { endIfStuck } from ${JSON.stringify(join(__dirname, '../src/util/stuckexit.ts'))};`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', imports + code], { stdio: 'ignore', env });
  started.push(child);
  return child;
}

/** A read that never ends keeps Node from exiting. A pipe nobody writes to stands in for the network drive. */
function runStuck(env?: NodeJS.ProcessEnv) {
  const pipe = join(tempDir('stuck-exit'), 'pipe');
  execFileSync('mkfifo', [pipe]);
  const code = `
    open(${JSON.stringify(pipe)}, 'r');
    process.once('exit', () => endIfStuck());
    setTimeout(() => process.exit(), 100);`;
  return run(code, env);
}

/** The signal that ended the process, or 'still running' after ten seconds. */
const endOf = (child: ChildProcess) =>
  Promise.race([once(child, 'exit').then(([, signal]) => signal), sleep(10_000, 'still running', { ref: false })]);

it.skipIf(isRunInSandbox)(
  'a process with a read that never ends still ends when it exits',
  { timeout: 20_000 },
  async () => {
    expect(await endOf(runStuck())).toBe('SIGKILL');
  },
);

// The folders in PATH can be on the drive that is gone, as can the current one.
it.skipIf(isRunInSandbox)('ends it also when the programs in its PATH never answer', { timeout: 20_000 }, async () => {
  const bin = tempDir('stuck-exit-bin');
  for (const name of ['sleep', 'ps', 'sed']) {
    writeFileSync(join(bin, name), '#!/bin/sh\nexec /bin/sleep 15\n');
    chmodSync(join(bin, name), 0o755);
  }
  expect(await endOf(runStuck({ ...process.env, PATH: `${bin}:${process.env.PATH}` }))).toBe('SIGKILL');
});

// The other process stands in for one that got quail's process id after quail had gone.
it('leaves a process alone that is not the one that asked', { timeout: 20_000 }, async () => {
  const other = spawn('/bin/sleep', ['30'], { stdio: 'ignore' });
  started.push(other);
  expect(await endOf(run(`endIfStuck(${other.pid}); process.exit();`))).toBeNull();
  await sleep(2500);
  expect([other.exitCode, other.signalCode]).toEqual([null, null]);
});
