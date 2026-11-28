import chalk from 'chalk';
import type { Config } from '../config';
import { suggestCommand } from '../shellcmd';
import { theme } from '../ui/theme';
import type { CliArgs } from './args';
import { fail } from './fail';

/** `quail cmd <what you want>`: suggest one shell command; `--raw` prints only the command (for the shell widget). */
export async function cmdCommand(config: Config, { rest, values }: CliArgs) {
  const request = rest.join(' ');
  if (!request.trim()) fail('Usage: quail cmd <what you want to do>');
  try {
    const { command, explanation } = await suggestCommand(config, request, process.cwd());
    if (!command) fail('No command suggested.');
    if (values.raw) return process.stdout.write(command);
    console.log(`\n  ${chalk.hex(theme.cream)(command)}\n  ${chalk.hex(theme.faint)(explanation)}\n`);
  } catch (e) {
    fail((e as Error).message);
  }
}
