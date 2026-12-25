import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { tempDir } from './helpers';

// A file read that never ends keeps Node from exiting. A pipe that nobody writes to stands in for the network drive.
it('a process with a read that never ends still ends when it exits', { timeout: 20_000 }, async () => {
  const pipe = join(tempDir('stuck-exit'), 'pipe');
  execFileSync('mkfifo', [pipe]);
  const code = `
    import { open } from 'node:fs/promises';
    import { endIfStuck } from ${JSON.stringify(join(__dirname, '../src/util/stuckexit.ts'))};
    open(${JSON.stringify(pipe)}, 'r');
    process.once('exit', endIfStuck);
    setTimeout(() => process.exit(), 100);`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: 'ignore' });
  const guard = setTimeout(() => child.kill('SIGTERM'), 10_000);
  const [, signal] = await once(child, 'exit');
  clearTimeout(guard);
  expect(signal).toBe('SIGKILL');
});
