import chalk from 'chalk';
import { PIPED_NOTE } from '../agent/contextnote';
import { inputBlock } from '../attachments';
import type { Config } from '../config';
import { theme } from '../style';
import { writtenOut } from '../util/text';
import type { CliArgs } from './args';
import { fail } from './fail';
import { say } from './print';
import { suggestCommand } from './shellcmd';
import { PIPE_WAIT_MS, pipedText } from './stdin';

/** How much piped text goes with a request: enough to show what the data looks like, and a second or two to read. */
const PIPED_CHARS = 8000;

/**
 * `quail cmd <what you want>`: suggest one shell command; `--raw` prints only the command (for the shell widget).
 * Piped text goes with the request, as it does for `quail -p`.
 */
export async function cmdCommand(config: Config, { rest, values }: CliArgs) {
  const request = rest.join(' ');
  if (!request.trim()) fail('Usage: quail cmd <what you want to do>');
  try {
    const { command, explanation } = await suggestCommand(config, request + (await pipedInput()), process.cwd());
    if (!command) fail('No command suggested.');
    // Written out for a reader; the shell widget reads --raw through a pipe and gets the command itself.
    const shown = writtenOut(command);
    if (values.raw) return process.stdout.write(process.stdout.isTTY ? shown : command);
    say(`\n  ${chalk.hex(theme.cream)(shown)}\n  ${chalk.hex(theme.faint)(explanation)}\n`);
  } catch (e) {
    fail((e as Error).message);
  }
}

/**
 * The piped text as the block that follows the request, with the note that it is data; empty when there is none. At
 * most PIPED_CHARS are read, so an input that never ends (`yes | quail cmd …`) still gets its answer.
 */
async function pipedInput(): Promise<string> {
  const { text, cut } = await pipedText({ waitMs: PIPE_WAIT_MS, maxChars: PIPED_CHARS });
  if (!text) return '';
  if (cut)
    process.stderr.write(
      chalk.hex(theme.warn)(
        `quail: only the first ${PIPED_CHARS.toLocaleString('en-US')} characters of what was piped in went with the request.\n`,
      ),
    );
  return `${inputBlock(text)}\n\n${PIPED_NOTE}`;
}
