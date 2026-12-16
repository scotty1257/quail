import chalk from 'chalk';
import { theme } from '../style';

/** Print an error to stderr and exit (1 by default; 2 for a command line that could not be read). */
export function fail(msg: string, code = 1): never {
  process.stderr.write(`${chalk.hex(theme.err)('✗')} ${msg}\n`);
  process.exit(code);
}
