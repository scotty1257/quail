import type { Config } from '../config';
import type { CliArgs } from './args';
import { assistantCommand } from './assistant';
import { benchCommand } from './bench';
import { cmdCommand } from './cmd';
import { configCommand } from './config';
import { doctorCommand } from './doctor';
import { evalCommand } from './eval';
import { HELP } from './help';
import { keepCommand } from './keep';
import { mailCommand } from './mail';
import { memoryCommand } from './memory';
import { modelsCommand } from './models';
import { profileCommand } from './profile';
import { pullCommand } from './pull';
import { remoteCommand } from './remote';
import { scheduleCommand } from './schedule';
import { serveCommand } from './serve';
import { sessionsCommand } from './sessions';
import { settingsCommand } from './settings';
import { setupCommand } from './setup';
import { shellInitCommand } from './shell-init';
import { statsCommand } from './stats';
import { trustCommand } from './trust';
import { webCommand } from './web';

/** A subcommand that runs and returns, without a session: it gets the loaded config and the parsed arguments. */
export type Command = (config: Config, args: CliArgs) => unknown;

/** The subcommands that don't start a session, by the name typed after `quail`. */
export const COMMANDS: Readonly<Record<string, Command>> = {
  models: modelsCommand,
  pull: pullCommand,
  memory: memoryCommand,
  memories: memoryCommand,
  config: configCommand,
  settings: settingsCommand,
  help: () => console.log(HELP),
  cmd: cmdCommand,
  'shell-init': shellInitCommand,
  eval: evalCommand,
  setup: setupCommand,
  bench: benchCommand,
  stats: statsCommand,
  profile: profileCommand,
  serve: serveCommand,
  schedule: scheduleCommand,
  sessions: sessionsCommand,
  doctor: doctorCommand,
  trust: trustCommand,
  web: webCommand,
  remote: remoteCommand,
  mail: mailCommand,
  keep: keepCommand,
  assistant: assistantCommand,
};

/** The subcommands that start a session; any other first word is the start of a chat prompt. */
export const SESSION_COMMANDS = ['chat', 'code', 'work', 'ask', 'today'] as const;

/** The command run for `quail <sub>`, or undefined when `sub` starts a session or a prompt. */
export function commandFor(sub: string | undefined): Command | undefined {
  return sub !== undefined && Object.hasOwn(COMMANDS, sub) ? COMMANDS[sub] : undefined;
}

/** Every word quail reads as a subcommand, in the order a tie between suggestions is broken. */
const SUBCOMMANDS: readonly string[] = [...SESSION_COMMANDS, ...Object.keys(COMMANDS)];

/**
 * Edits (insert, delete, substitute, or swap two neighbours) that turn `a` into `b`: the optimal string alignment
 * distance. Swaps count once because `modles` for `models` is the commonest slip.
 */
export function editDistance(a: string, b: string): number {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array<number>(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1])
        d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
    }
  return d[a.length][b.length];
}

/**
 * The subcommand a lone word was probably meant to be, or undefined when it should run as a prompt.
 *
 * `quail <words>` is a chat prompt, so only a narrow case counts as a typo: the whole command line is one
 * lowercase word (no flags, no other words), it isn't a subcommand, and it is within two edits of one. When either
 * word is four letters or fewer, one edit is the limit, so openers like `hello` (two from `help`) and `todo` (two
 * from `today`) still start a chat.
 */
export function mistypedCommand(argv: readonly string[]): string | undefined {
  if (argv.length !== 1) return;
  const word = argv[0];
  if (!/^[a-z][a-z-]*$/.test(word) || SUBCOMMANDS.includes(word)) return;
  let best: { name: string; distance: number } | undefined;
  for (const name of SUBCOMMANDS) {
    // Short words are often real one-word messages ("what", "node"), so for them only a swap of two neighbouring
    // letters ("cdoe") counts; longer ones allow up to two edits.
    const short = Math.min(word.length, name.length) <= 4;
    const distance = short ? (isSwap(word, name) ? 1 : Number.POSITIVE_INFINITY) : editDistance(word, name);
    if (distance <= 2 && (!best || distance < best.distance)) best = { name, distance };
  }
  return best?.name;
}

/** Whether `a` is `b` with exactly two neighbouring letters swapped. */
function isSwap(a: string, b: string): boolean {
  if (a.length !== b.length || a === b) return false;
  const diff = [...a].flatMap((c, i) => (c === b[i] ? [] : [i]));
  return diff.length === 2 && diff[1] === diff[0] + 1 && a[diff[0]] === b[diff[1]] && a[diff[1]] === b[diff[0]];
}
