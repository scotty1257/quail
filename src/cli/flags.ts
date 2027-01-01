import { isMode } from '../config';
import { wholeNumber } from '../util/number';
import { type CliArgs, type CliValues, UsageError } from './args';

type Flag = keyof CliValues;

/** What `quail bench` replays or runs, and where the result goes. */
const BENCH_RESULT: readonly Flag[] = ['label', 'model', 'out'];

/**
 * The flags each subcommand reads. parseArgs knows one list for the whole command line, so it takes `--host` after
 * `quail serve` too; without this table the flag would be ignored without a word. An action that reads other flags
 * than its subcommand has its own row, `web enroll`.
 */
const FLAGS: Readonly<Record<string, readonly Flag[]>> = {
  assistant: [],
  'assistant may': ['for-good'],
  'assistant quiet': ['anyone', 'never'],
  'assistant yes': ['from-now-on'],
  bench: [],
  'bench context': [...BENCH_RESULT, 'depths'],
  'bench forced': [...BENCH_RESULT, 'fixtures', 'reasoning'],
  'bench live': [...BENCH_RESULT, 'record', 'tasks'],
  'bench record': [...BENCH_RESULT, 'record', 'tasks'],
  'bench resume': [...BENCH_RESULT, 'fixtures', 'reasoning'],
  'bench run': [...BENCH_RESULT, 'fixtures', 'reasoning', 'tasks'],
  'bench verify': ['fixtures', 'model', 'reasoning'],
  cmd: ['raw'],
  config: [],
  doctor: [],
  eval: ['models', 'record', 'runs', 'suggest', 'suite', 'tasks'],
  'eval compare': ['metric'],
  help: [],
  keep: [],
  mail: [],
  'mail test': ['send'],
  memories: [],
  memory: [],
  models: [],
  'models nvidia': ['refresh'],
  'models openrouter': ['refresh'],
  profile: [],
  'profile llama': ['model', 'reasoning', 'url'],
  'profile pin': ['ctx', 'id', 'keep-alive', 'kv', 'model', 'no-draft', 'parallel', 'reasoning'],
  pull: ['vision'],
  remote: [],
  schedule: [],
  serve: ['auto', 'port', 'token'],
  sessions: [],
  settings: [],
  setup: [],
  'setup nvidia': ['remove'],
  'setup openrouter': ['remove'],
  'setup tinyfish': ['remove'],
  'shell-init': [],
  stats: ['days'],
  trust: [],
  web: ['host', 'origin', 'port'],
  'web enrol': [],
  'web enroll': [],
  'web token': [],
};

/** What `quail`, `quail code` and the rest of the commands that start a session read. */
const SESSION_FLAGS: readonly Flag[] = [
  'allow',
  'auto',
  'continue',
  'deny',
  'inline',
  'model',
  'no-think',
  'output-format',
  'plan',
  'print',
  'resume',
  'think',
  'worktree',
];

const dashed = (flags: readonly Flag[]) => flags.map((flag) => `--${flag}`).join(', ');

/** The row of FLAGS a command line falls under, or undefined for one that starts a session. */
function rowFor({ sub, rest }: CliArgs): string | undefined {
  if (sub === undefined || !Object.hasOwn(FLAGS, sub)) return undefined;
  const action = `${sub} ${rest[0]}`;
  return Object.hasOwn(FLAGS, action) ? action : sub;
}

/** Throws a UsageError for the first flag the command would ignore, naming the flags it takes instead. */
export function refuseUnreadFlags(args: CliArgs): void {
  const row = rowFor(args);
  const takes = row ? FLAGS[row] : SESSION_FLAGS;
  const unread = (Object.keys(args.values) as Flag[]).find((flag) => !takes.includes(flag));
  if (!unread) return;
  const refusal = `${row ? `quail ${row}` : sessionName(args)} doesn't take --${unread}`;
  // The same flag on another action of this subcommand is what was probably meant.
  const readers = row
    ? Object.keys(FLAGS).filter((r) => r.split(' ')[0] === args.sub && FLAGS[r].includes(unread))
    : [];
  if (readers.length) {
    const names = readers.map((r) => `quail ${r}`).join(', ');
    throw new UsageError(`${refusal}: ${names} ${readers.length > 1 ? 'do' : 'does'}.`);
  }
  throw new UsageError(`${refusal}. ${takes.length ? `It takes ${dashed(takes)}.` : 'It takes no options.'}`);
}

/** Two flags that ask for opposite things, or name two conversations: following one drops the other without a word. */
const CONTRADICTIONS: readonly (readonly [Flag, Flag])[] = [
  ['think', 'no-think'],
  ['continue', 'resume'],
];

/** Throws a UsageError when the command line has both flags of such a pair. */
export function refuseContradictions({ values }: CliArgs): void {
  const both = CONTRADICTIONS.find((pair) => pair.every((flag) => values[flag] !== undefined));
  if (both) throw new UsageError(`--${both[0]} and --${both[1]} contradict each other. Give one of them.`);
}

/** `quail code` for a named mode; plain `quail` for a bare prompt, whose first word is not a command. */
const sessionName = ({ sub }: CliArgs) => (isMode(sub) || sub === 'today' ? `quail ${sub}` : 'quail');

/** The port in `text`, or a sentence saying it isn't one. */
export function readPort(text: string): number | string {
  return wholeNumber(text, 0, 65535) ?? `Not a port: ${text || '""'}. Give a number from 0 to 65535.`;
}
