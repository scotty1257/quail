import chalk from 'chalk';
import type { Config } from '../config';
import { theme } from '../ui/theme';

/** Start configured MCP servers before the session exists (their tools are part of the prompt prefix). */
export async function startMcpServers(config: Config, interactive: boolean) {
  if (!Object.keys(config.mcp?.servers ?? {}).length) return;
  const { startMcp } = await import('../mcp');
  const { failed } = await startMcp(config);
  // The app shows failures as notices; elsewhere they go to stderr.
  if (!interactive)
    for (const f of failed) process.stderr.write(chalk.hex(theme.warn)(`quail: MCP server ${f.name}: ${f.error}\n`));
}
