import chalk from 'chalk';
import { type Config, currentIssues } from '../config';
import { effectiveMcpServers } from '../extensions/mcpservers';
import { theme } from '../style';

/**
 * Start configured MCP servers, and those of enabled plugins, before the session exists (their tools are part of the
 * prompt prefix). With none turned on, the MCP module isn't loaded at all.
 */
export async function startMcpServers(config: Config, interactive: boolean) {
  if (!effectiveMcpServers(config).some((s) => s.cfg.enabled !== false)) return;
  const { startMcp } = await import('../mcp');
  const { failed, warnings } = await startMcp(config);
  // The app shows failures and skipped tools as notices; elsewhere they go to stderr.
  if (interactive) return;
  for (const f of failed) process.stderr.write(chalk.hex(theme.warn)(`quail: MCP server ${f.name}: ${f.error}\n`));
  for (const w of warnings) process.stderr.write(chalk.hex(theme.warn)(`quail: ${w}\n`));
  // What is wrong with a rule for a server's tool shows once the server has run. The rest is on stderr already.
  const said = new Set(config.configIssues?.map((i) => i.message));
  for (const i of currentIssues(config))
    if (!said.has(i.message)) process.stderr.write(chalk.hex(theme.warn)(`quail: config ${i.path} ${i.message}\n`));
}
