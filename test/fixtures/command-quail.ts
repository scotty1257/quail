import { existsSync } from 'node:fs';
import { DEFAULTS } from '../../src/config';
import { runCommandTool, startJob } from '../../src/tools/shell';

/*
 * A quail that starts one command and then ends in the way its test asks for (test/command-guard.test.ts): it is
 * stuck, its event loop never running again, until the test kills it, or it leaves by itself once `ready` is there.
 */

const { cwd, command, background, sandbox, ready } = JSON.parse(process.argv[2]!);

if (background) startJob(command, cwd, sandbox);
else void runCommandTool.run({ command }, { cwd, sandbox, config: DEFAULTS, signal: new AbortController().signal });

if (ready) setInterval(() => existsSync(ready) && process.exit(0), 20);
// Without using the processor, unlike a loop.
else Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
