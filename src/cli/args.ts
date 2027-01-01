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
  send: { type: 'boolean' },
  'from-now-on': { type: 'boolean' },
  'for-good': { type: 'boolean' },
  anyone: { type: 'boolean' },
  never: { type: 'boolean' },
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

/** A command line that quail cannot read (an unknown flag, a flag missing its value): reported in a sentence, not a stack. */
export class UsageError extends Error {}

const parseFlags = (args: string[]) => parseArgs({ args, allowPositionals: true, options: OPTIONS, tokens: true });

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
  /** The positional words and the values of -p in the order they were typed, for gatherPrompt. */
  words: { text: string; print: boolean }[];
  values: CliValues;
  /** The name from --worktree=name, if one was given. */
  worktreeName: string | undefined;
}

/** The long name of each one-letter flag. */
const LONG = new Map(Object.entries(OPTIONS).flatMap(([name, o]) => ('short' in o ? [[o.short as string, name]] : [])));

/**
 * Text after `-p` that starts with a dash and can only be a prompt: a number, or words with no `=` before the first
 * space (`-5 + 3`, `- one`). Anything else there may be a flag, so parseArgs refuses it.
 */
const DASH_PROMPT = /^-(?:[\d.]|[^=]*\s)/;

/** The arguments with what parseArgs misreads written out in full: `-p "-5 + 3"`, and `-p=hi`, which it takes as "=hi". */
function writtenOut(argv: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') return [...out, ...argv.slice(i)];
    if ((arg === '-p' || arg === '--print') && DASH_PROMPT.test(argv[i + 1] ?? '')) {
      out.push(`--print=${argv[++i]}`);
      continue;
    }
    const [, short, value] = /^-(\w)=(.*)$/s.exec(arg) ?? [];
    const long = LONG.get(short);
    out.push(long ? `--${long}=${value}` : arg);
  }
  return out;
}

const HINT = 'Run quail --help for the options.';
const missingValue = (flag: string) => `The option ${flag} needs a value. ${HINT}`;

/**
 * The first flag given an empty value, as a script does when its variable is unset: read on, it would pass for the
 * flag not being there and quail would run on the default. Not --print: an empty prompt has its own sentence, and
 * `quail ask` may read the question from a pipe.
 */
function emptyFlag(values: CliValues): string | undefined {
  const given = Object.entries(values).filter(([flag]) => flag !== 'print');
  return given.find(([, value]) => [value].flat().some((v) => typeof v === 'string' && !v.trim()))?.[0];
}

/** The first flag typed again that has room for one value: parseArgs keeps the last and drops the others silently. */
function repeatedFlag(typed: string[], worktreeNames: string[]): string | undefined {
  if (worktreeNames.length > 1) return 'worktree';
  // The values of -p are one prompt with the words round them (gatherPrompt), and a switch typed twice is still on.
  const single = (flag: string) => {
    const option = OPTIONS[flag as keyof typeof OPTIONS];
    return option.type === 'string' && !('multiple' in option) && flag !== 'print';
  };
  return typed.find((flag, i) => single(flag) && typed.indexOf(flag) !== i);
}

/** The sentence for a parseArgs failure, naming the flag it was about. */
function usageMessage(e: { code: string; message: string }): string {
  const flag = e.message.match(/'(-[^']*)'/)?.[1];
  if (e.code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION') {
    const words = flag && /^-[^a-z-]/i.test(flag) ? 'To send text that starts with a dash, put -- before it. ' : '';
    return `Unknown option ${flag?.trim() ?? ''}. ${words}${HINT}`.replace('  ', ' ');
  }
  const long = e.message.match(/use '(--[\w-]+)=/)?.[1];
  if (flag && long)
    return `The option ${flag} needs a value. For one that starts with a dash, write ${long}="…". ${HINT}`;
  if (flag && /missing/.test(e.message)) return missingValue(flag);
  return `${e.message.split('.')[0]}. ${HINT}`;
}

/**
 * Parse quail's arguments (without node and the script path). Throws UsageError on an unknown flag, one whose value is
 * missing or empty, and one given two values where it takes one. Anything else parseArgs throws is a bug and is left as
 * it is.
 */
export function parseCliArgs(argv: string[]): CliArgs {
  // --worktree takes an optional value (--worktree=name), which parseArgs can't express.
  const worktreeNames: string[] = [];
  const written = writtenOut(argv);
  const end = written.includes('--') ? written.indexOf('--') : written.length;
  const args = written.map((a, i) => {
    // What follows -- is the prompt's words, whatever they look like.
    const name = i < end ? a.match(/^--worktree=(.+)$/)?.[1] : undefined;
    if (!name) return a;
    worktreeNames.push(name);
    return '--worktree';
  });
  let parsed: ReturnType<typeof parseFlags>;
  try {
    parsed = parseFlags(args);
  } catch (e) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === 'string' && code.startsWith('ERR_PARSE_ARGS_')) throw new UsageError(usageMessage(e as never));
    throw e;
  }
  const { values, positionals, tokens } = parsed;
  const empty = emptyFlag(values);
  if (empty) throw new UsageError(missingValue(`--${empty}`));
  const twice = repeatedFlag(
    tokens.flatMap((t) => (t.kind === 'option' ? [t.name] : [])),
    worktreeNames,
  );
  if (twice)
    throw new UsageError(
      `The option --${twice} is given more than once, and only one value can apply. Give it once. ${HINT}`,
    );
  const words = tokens.flatMap((t) => {
    if (t.kind === 'positional') return [{ text: t.value, print: false }];
    return t.kind === 'option' && t.name === 'print' ? [{ text: t.value ?? '', print: true }] : [];
  });
  return {
    sub: positionals[0],
    positionals,
    rest: positionals.slice(1),
    words,
    values,
    worktreeName: worktreeNames[0],
  };
}
