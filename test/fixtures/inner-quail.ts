import { DEFAULTS } from '../../src/config';
import { StdioTransport } from '../../src/mcp/stdio';
import type { McpServerConfig, TransportEvents } from '../../src/mcp/transport';
import type { ToolResult } from '../../src/tools/registry';
import { runCommandTool } from '../../src/tools/shell';

/*
 * A quail that runs one command as run_command does and prints what the model would get, or starts one MCP server and
 * prints the first thing it says, or why it ended. For a test that starts it in a sandbox (test/sandbox-nested.test.ts).
 */

const { command, server, cwd, sandbox } = JSON.parse(process.argv[2]!);

async function commandOutput(): Promise<string> {
  const signal = new AbortController().signal;
  const holds = { carries: () => ({ holds: [], background: false, shared: [] }), mayRead: () => true };
  const result = await runCommandTool.run({ command }, { cwd, sandbox, config: DEFAULTS, signal, ...holds });
  return (result as ToolResult).output;
}

async function firstWords(cfg: McpServerConfig): Promise<string> {
  let transport: StdioTransport | undefined;
  const words = await new Promise<string>((resolve) => {
    const events = { onText: resolve, onClosed: resolve } as unknown as TransportEvents;
    transport = new StdioTransport(cfg, events, 'inner');
    transport.connect();
  });
  transport?.stop();
  return words;
}

console.log(await (server ? firstWords(server) : commandOutput()));
