import type { Readable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import chalk from 'chalk';
import { wholeCharacters } from '../interaction/text';
import { theme } from '../style';
import { fail } from './fail';

/**
 * How long `quail -p` waits for the first piped text. A stdin that is open but silent looks the same whether a slow
 * command is behind it or nothing ever will be (a script or a program that started quail and left it open), and that
 * run must not wait for ever.
 */
export const PIPE_WAIT_MS = 5000;

/** The most piped text a message may carry: more than fits in the context window of any model quail can use. */
export const MAX_PIPED_CHARS = 10_000_000;

/** How much blank space is read past `maxChars` in search of text: an input of nothing but blank lines may not end. */
const BLANK_CHARS = 64_000;

/** How readPiped reads. */
export interface PipeLimits {
  /** Give up when nothing came within this time; without it, wait for the first text for as long as it takes. */
  waitMs?: number;
  /** Stop once there is more text than this, not counting blank space around it; without it, read to the end. */
  maxChars?: number;
}

/** Piped text without the blank space around it, and whether it was cut at `maxChars`. */
export interface Piped {
  text: string;
  cut: boolean;
}

/**
 * What is piped into `input`, or undefined when nothing came within `waitMs`. Once some text has come it waits for the
 * rest however long that takes, up to `maxChars`: `yes | quail cmd …` never ends.
 */
export function readPiped(
  input: Readable,
  { waitMs, maxChars = Infinity }: PipeLimits = {},
): Promise<Piped | undefined> {
  return new Promise((resolve, reject) => {
    const decoder = new StringDecoder('utf8');
    const parts: string[] = [];
    let length = 0;
    const read = (): Piped => {
      const text = parts.join('').trim();
      return { text: wholeCharacters(text, maxChars).trimEnd(), cut: text.length > maxChars };
    };
    // Paused, not only ignored: a stdin still being read keeps the process alive after its answer.
    const stop = () => void input.off('data', add).pause();
    const add = (chunk: Buffer) => {
      clearTimeout(timer);
      const part = decoder.write(chunk);
      parts.push(part);
      length += part.length;
      if (length <= maxChars) return;
      const soFar = read();
      if (!soFar.cut && length <= maxChars + BLANK_CHARS) return;
      stop();
      resolve({ ...soFar, cut: true });
    };
    const giveUp = () => {
      stop();
      resolve(undefined);
    };
    const timer = waitMs === undefined ? undefined : setTimeout(giveUp, waitMs);
    input.on('data', add);
    input.once('end', () => {
      clearTimeout(timer);
      parts.push(decoder.end());
      resolve(read());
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
export async function pipedText(limits: PipeLimits = {}): Promise<Piped> {
  const none = { text: '', cut: false };
  if (process.stdin.isTTY) return none;
  const piped = await readPiped(process.stdin, limits).catch((e: Error) =>
    fail(`Couldn't read what was piped in: ${e.message}`),
  );
  if (piped === undefined)
    process.stderr.write(
      chalk.hex(theme.warn)(
        `quail: nothing was piped in within ${(limits.waitMs ?? 0) / 1000} seconds, so the prompt was sent alone. For a slow command, save its output to a file and add < file. To skip this wait, add < /dev/null.\n`,
      ),
    );
  return piped ?? none;
}

/**
 * The piped text that goes with a message, all of it. More than any model takes stops quail with a sentence, as soon
 * as that much has come: `yes | quail -p …` never ends, and half a text sent as if it were whole gets a wrong answer.
 */
export async function pipedMessage(waitMs?: number): Promise<string> {
  const { text, cut } = await pipedText({ waitMs, maxChars: MAX_PIPED_CHARS });
  if (cut)
    fail(
      `More than ${MAX_PIPED_CHARS / 1e6} million characters were piped in. No model takes that much, so nothing was sent. Pipe in a part of it, such as the first 100 KB with head -c 100000.`,
    );
  return text;
}
