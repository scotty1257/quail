import { existsSync } from 'node:fs';
import { DEFAULTS } from '../../src/config';
import { StdioTransport } from '../../src/mcp/stdio';
import type { TransportEvents } from '../../src/mcp/transport';
import { runCommandTool, startJob } from '../../src/tools/shell';

/*
 * A quail that starts one command or MCP server and then ends in the way its test asks for
 * (test/command-guard.test.ts): it is stuck, its event loop never running again, until the test kills it, or it leaves
 * by itself once `ready` is there.
 */

const { cwd, command, server, background, sandbox, ready } = JSON.parse(process.argv[2]!);

const events = { onText: () => {}, onClosed: () => {} } as unknown as TransportEvents;
const transport = server && new StdioTransport(server, events);
if (transport) transport.connect();
else if (background) startJob(command, cwd, sandbox);
else void runCommandTool.run({ command }, { cwd, sandbox, config: DEFAULTS, signal: new AbortController().signal });

if (ready)
  setInterval(() => {
    if (!existsSync(ready)) return;
    // As the exit hook of src/mcp does; the one of src/tools/shell.ts is there already.
    transport?.stop();
    process.exit(0);
  }, 20);
// Without using the processor, unlike a loop.
else Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
