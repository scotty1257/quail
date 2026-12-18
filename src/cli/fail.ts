import chalk from 'chalk';
import { theme } from '../style';

/** Print an error to stderr and exit (1 by default). */
export function fail(msg: string, code = 1): never {
  process.stderr.write(`${chalk.hex(theme.err)('✗')} ${msg}\n`);
  process.exit(code);
}
