import { wholeNumber } from '../util/number';
import { type CliArgs, type CliValues, UsageError } from './args';

type Flag = keyof CliValues;

/**
 * The flags each subcommand reads. parseArgs knows one list for the whole command line, so it takes `--host` after
 * `quail serve` too; without this table the flag would be ignored without a word. An action that reads other flags
 * than its subcommand has its own row, `web enroll`.
 */
const FLAGS: Readonly<Record<string, readonly Flag[]>> = {
  serve: ['auto', 'port', 'token'],
  web: ['host', 'origin', 'port'],
  'web enroll': [],
  'web enrol': [],
  'web token': [],
};

const dashed = (flags: readonly Flag[]) => flags.map((flag) => `--${flag}`).join(', ');

/** Throws a UsageError for the first flag the subcommand would ignore, naming the flags it takes instead. */
export function refuseUnreadFlags({ sub, rest, values }: CliArgs): void {
  if (sub === undefined || !Object.hasOwn(FLAGS, sub)) return;
  const action = `${sub} ${rest[0]}`;
  const name = Object.hasOwn(FLAGS, action) ? action : sub;
  const takes = FLAGS[name];
  const unread = (Object.keys(values) as Flag[]).find((flag) => !takes.includes(flag));
  if (!unread) return;
  const refusal = `quail ${name} doesn't take --${unread}`;
  // The same flag on another action of this subcommand is what was probably meant.
  const reads = Object.keys(FLAGS).filter((row) => row.split(' ')[0] === sub && FLAGS[row].includes(unread));
  if (reads.length)
    throw new UsageError(
      `${refusal}: ${reads.map((row) => `quail ${row}`).join(', ')} ${reads.length > 1 ? 'do' : 'does'}.`,
    );
  throw new UsageError(`${refusal}. ${takes.length ? `It takes ${dashed(takes)}.` : 'It takes no options.'}`);
}

/** The port in `text`, or a sentence saying it isn't one. */
export function readPort(text: string): number | string {
  return wholeNumber(text, 0, 65535) ?? `Not a port: ${text || '""'}. Give a number from 0 to 65535.`;
}
