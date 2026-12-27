import { DEFAULTS } from '../../src/config';
import type { ToolResult } from '../../src/tools/registry';
import { runCommandTool } from '../../src/tools/shell';

/*
 * A quail that runs one command as run_command does and prints what the model would get, for a test that starts it in a
 * sandbox (test/sandbox-nested.test.ts).
 */

const { command, cwd, sandbox } = JSON.parse(process.argv[2]!);
const signal = new AbortController().signal;
const result = await runCommandTool.run({ command }, { cwd, sandbox, config: DEFAULTS, signal });
console.log((result as ToolResult).output);
