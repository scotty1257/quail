import { parseArgs } from 'node:util';

/** Every flag quail accepts, for every subcommand: parseArgs rejects anything not listed. */
export const OPTIONS = {
  plan: { type: 'boolean' },
  worktree: { type: 'boolean', short: 'w' },
  allow: { type: 'string', multiple: true },
  deny: { type: 'string', multiple: true },
  'output-format': { type: 'string' },
  model: { type: 'string', short: 'm' },
  continue: { type: 'boolean', short: 'c' },
  resume: { type: 'string', short: 'r' },
  auto: { type: 'boolean' },
  think: { type: 'boolean' },
  'no-think': { type: 'boolean' },
  inline: { type: 'boolean' },
  print: { type: 'string', short: 'p' },
  models: { type: 'string' },
  suite: { type: 'string' },
  suggest: { type: 'boolean' },
  runs: { type: 'string' },
  remove: { type: 'boolean' },
  vision: { type: 'boolean' },
  refresh: { type: 'boolean' },
  raw: { type: 'boolean' },
  out: { type: 'string' },
  label: { type: 'string' },
  fixtures: { type: 'string' },
  reasoning: { type: 'string' },
  tasks: { type: 'string' },
  record: { type: 'string' },
  metric: { type: 'string' },
  ctx: { type: 'string' },
  id: { type: 'string' },
  kv: { type: 'string' },
  parallel: { type: 'string' },
  'keep-alive': { type: 'string' },
  'no-draft': { type: 'boolean' },
  url: { type: 'string' },
  token: { type: 'string' },
  port: { type: 'string' },
  host: { type: 'string' },
  origin: { type: 'string' },
  days: { type: 'string' },
  depths: { type: 'string' },
  help: { type: 'boolean', short: 'h' },
  version: { type: 'boolean', short: 'v' },
} as const;

const parseFlags = (args: string[]) => parseArgs({ args, allowPositionals: true, options: OPTIONS });

/** The parsed flags, typed from OPTIONS (booleans as boolean, strings as string, repeatable ones as arrays). */
export type CliValues = ReturnType<typeof parseFlags>['values'];

/** The command line, parsed once: what every subcommand and the chat start-up read. */
export interface CliArgs {
  /** The first positional word: a subcommand name, or the first word of a prompt. */
  sub: string | undefined;
  /** Every positional word, the subcommand included. */
  positionals: string[];
  /** The positional words after the subcommand. */
  rest: string[];
  values: CliValues;
  /** The name from --worktree=name, if one was given. */
  worktreeName: string | undefined;
}

/** Parse quail's arguments (without node and the script path). Throws on an unknown flag, as parseArgs does. */
export function parseCliArgs(argv: string[]): CliArgs {
  // --worktree takes an optional value (--worktree=name), which parseArgs can't express.
  let worktreeName: string | undefined;
  const args = argv.map((a) => {
    const m = a.match(/^--worktree=(.+)$/);
    if (!m) return a;
    worktreeName = m[1];
    return '--worktree';
  });
  const { values, positionals } = parseFlags(args);
  return { sub: positionals[0], positionals, rest: positionals.slice(1), values, worktreeName };
}
