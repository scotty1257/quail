import { DEFAULTS } from '../../src/config';
import { type LspStartError, lspFor } from '../../src/lsp';
import type { ToolResult } from '../../src/tools/registry';
import { runCommandTool } from '../../src/tools/shell';

/*
 * A quail that runs one command as run_command does and prints what the model would get, for a test that starts it in a
 * sandbox (test/sandbox-nested.test.ts). With a `server` it starts that as the project's language server, and prints why
 * there is none and what the owner is told to do.
 */

const { command, server, ...given } = JSON.parse(process.argv[2]!);
const signal = new AbortController().signal;
if (server) {
  const limits = { isOffline: !!given.offline };
  await lspFor(given.cwd, 'a.ts', { ts: server }, limits).catch((e: LspStartError) => console.log(`${e}\n${e.fix}`));
} else {
  const result = await runCommandTool.run({ command }, { ...given, config: DEFAULTS, signal });
  console.log((result as ToolResult).output);
}
