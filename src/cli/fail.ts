import chalk from 'chalk';
import { theme } from '../style';
import { displaySafe } from '../util/text';

/** Print an error to stderr and exit (1 by default). It can hold a server's or a model's words, so it is made safe. */
export function fail(msg: string, code = 1): never {
  sayFailed(msg);
  process.exit(code);
}

/**
 * Like fail, for a command that has printed something first: quail exits with 1 once that is out. Exiting at once
 * loses whatever a pipe has not taken yet, all but the first 64 KB.
 */
export function failWhenPrinted(msg: string): void {
  sayFailed(msg);
  process.exitCode = 1;
}

const sayFailed = (msg: string) => process.stderr.write(`${chalk.hex(theme.err)('✗')} ${displaySafe(msg)}\n`);
