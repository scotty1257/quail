import chalk from 'chalk';
import { theme } from '../ui/theme';

/** Print an error to stderr and exit 1: how every CLI path stops on a problem the user has to fix. */
export function fail(msg: string): never {
  process.stderr.write(`${chalk.hex(theme.err)('✗')} ${msg}\n`);
  process.exit(1);
}
