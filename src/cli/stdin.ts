import type { Readable } from 'node:stream';
import chalk from 'chalk';
import { theme } from '../style';
import { fail } from './fail';

/**
 * How long `quail -p` waits for the first piped text. A stdin that is open but silent looks the same whether a slow
 * command is behind it or nothing ever will be (a script or a program that started quail and left it open), and that
 * run must not wait for ever.
 */
export const PIPE_WAIT_MS = 5000;

/**
 * Everything piped into `input`, up to its end, or undefined when nothing came within `waitMs` (no limit when absent).
 * Once some text has come it waits for the rest however long that takes.
 */
export function readPiped(input: Readable, waitMs?: number): Promise<string | undefined> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const add = (chunk: Buffer) => {
      clearTimeout(timer);
      chunks.push(chunk);
    };
    const giveUp = () => {
      // Paused, not only ignored: a stdin still being read keeps the process alive after its answer.
      input.off('data', add).pause();
      resolve(undefined);
    };
    const timer = waitMs === undefined ? undefined : setTimeout(giveUp, waitMs);
    input.on('data', add);
    input.once('end', () => {
      clearTimeout(timer);
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    input.once('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
  });
}

/**
 * What was piped in to go with the prompt; empty at a terminal. Without `waitMs` it waits for as long as it takes, as
 * `quail ask` does; with it, quail goes on without the text when none has come by then, and says so.
 */
export async function pipedText(waitMs?: number): Promise<string> {
  if (process.stdin.isTTY) return '';
  const text = await readPiped(process.stdin, waitMs).catch((e: Error) =>
    fail(`Couldn't read what was piped in: ${e.message}`),
  );
  if (text === undefined)
    process.stderr.write(
      chalk.hex(theme.warn)(
        `quail: nothing was piped in within ${(waitMs ?? 0) / 1000} seconds, so the prompt was sent alone. For a slow command, save its output to a file and add < file. To skip this wait, add < /dev/null.\n`,
      ),
    );
  return text?.trim() ?? '';
}
