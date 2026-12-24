/**
 * The card for command output with a shape quail knows: compiler problems, `git log` or JSON. Display only: the model
 * reads the same bytes with or without it. The card takes the place of the raw text, so any doubt means no card and the
 * plain row. A detector must never break or slow a command: the work is bounded before anything is parsed, every
 * pattern is linear, and an exception means no card.
 */

import { basename } from 'node:path';
import type { CardDisplay, Problem, ProblemsCard, TableCard } from '../interaction/card';
import { buildJsonCard, buildProblemsCard, buildTableCard, tableFromJson } from '../interaction/card';
import { normalizeText } from '../util/text';
import { gitSubcommand } from './classify';
import { embeddedScripts, parseShellLine } from './shellwords';

/**
 * Longer output gets no card. run_command drops the head of output past 2,000,000 characters and keeps about the last
 * 1,000,000, so staying under that also means no card is ever made from cut output and claims to be whole.
 */
const MAX_OUTPUT = 900_000;
/** The longest JSON parsed at all. A table of rows can come from far more text than a tree card holds. */
const MAX_JSON = 262_144;
/** How much of one line is matched: far past what a card shows of a message. */
const MAX_LINE = 4000;
/** The longest command that is read. */
const MAX_COMMAND = 10_000;

// ── compiler problems ───────────────────────────────────────────────────────

/** tsc, plain: `src/a.ts(12,5): error TS2345: …`. */
const TSC_PLAIN = /^(.+?)\((\d+),(\d+)\): (error|warning) (TS\d+): (.*)$/s;
/** tsc, pretty: `src/a.ts:12:5 - error TS2345: …`. */
const TSC_PRETTY = /^(.+?):(\d+):(\d+) - (error|warning) (TS\d+): (.*)$/s;
/**
 * gcc, clang, swiftc and rustc's short form: `a.c:12:5: error: …`, `a.rs:1:2: error[E0308]: …`. Not notes. The column
 * is optional: XCTest reports a failed assertion as `T.swift:3: error: …`.
 */
const COLON = /^(.+?):(\d+):(?:(\d+):)? (?:fatal )?(error|warning)(?:\[(\w+)\])?: (.*)$/s;

/**
 * Extensions a bare name (no folder) must have to be a source file, so that a logger such as `app.server` is not one.
 * Only what these compilers and test runners name; anything in a folder needs no entry.
 */
const SOURCE_EXTENSIONS = new Set(
  'c h cc cpp cxx hh hpp m mm swift rs ts tsx mts cts js jsx mjs cjs go java kt py rb sh cs zig'.split(' '),
);
/**
 * What no file name here holds: a quote or backtick (quoted code), a URL, `: ` or `:12:` (a prefix from a log or a
 * search), a leading `+` or `-` (a diff), and a leading space, brace or commit hash (indented text, JSON, git log).
 */
const NOT_A_FILE = /["'`]|:\/\/|: |:\d+:|^([\s{[+-]|[0-9a-f]{7,40} )/;
const EXTENSION = /\.([A-Za-z][A-Za-z0-9]{0,11})$/;

/** Whether a match names a source file rather than a timestamp, a logger or a quotation holding `…:1:2: error:`. */
function isSourceFile(file: string): boolean {
  const extension = EXTENSION.exec(file)?.[1];
  if (!extension || NOT_A_FILE.test(file)) return false;
  return file.includes('/') || SOURCE_EXTENSIONS.has(extension.toLowerCase());
}

/**
 * The problem one line reports. `unlisted` is an error whose file is refused: a card would leave it out, so there is
 * none. tsc's `error TSnnnn` proves a compiler wrote the line, so its file may have any extension.
 */
function problemIn(line: string): Problem | 'unlisted' | undefined {
  const tsc = TSC_PLAIN.exec(line) ?? TSC_PRETTY.exec(line);
  const match = tsc ?? COLON.exec(line);
  if (!match) return undefined;
  const [, file, row, column, severity, code, message] = match;
  const listed = tsc ? !NOT_A_FILE.test(file) : isSourceFile(file);
  if (!listed) return severity === 'error' ? 'unlisted' : undefined;
  return {
    file,
    line: Number(row),
    column: column === undefined ? undefined : Number(column),
    severity: severity as Problem['severity'],
    code,
    message,
  };
}

/** An error that names no file: the linker's, a build tool's or a compiler's own. A card would leave it out. */
const UNLOCATED = [
  /^(?:\S*\/)?ld: (?!warning:)/,
  /^(?:[\w./+-]+: )?(?:fatal )?error(?:\[\w+\])?: /,
  /^error TS\d+: /,
  /^Undefined symbols /,
  /^g?make(?:\[\d+\])?: \*\*\* /,
  // make's own complaint about a makefile: `Makefile:3: *** missing separator.  Stop.`
  /^[^:]+:\d+: \*\*\* /,
];
/**
 * Lines that only report errors listed elsewhere: the closing ones of rustc, cargo, swift build, just and bun, and
 * make saying a step failed or that it is waiting for the others (`make: *** [a.o] Error 1`; any other `make: ***` line
 * is a cause of its own). ninja's lines for that match nothing above. A failed command still needs a listed error
 * (commandProblems), for when one of these is the only report.
 */
const SUMMARIES = [
  /^error(?:: could not compile .* due to |: aborting due to )/,
  /^error: \w+ .* failed with a nonzero exit code\./,
  /^error: Build failed$/,
  /^error: Recipe .* failed on line \d+ with exit code \d+$/,
  /^error: script ".*" exited with code \d+$/,
  /^g?make(?:\[\d+\])?: \*\*\* (?:\[.*\] Error \d+$|Waiting for unfinished jobs)/,
];

const isUnlocatedError = (line: string) =>
  !SUMMARIES.some((pattern) => pattern.test(line)) && UNLOCATED.some((pattern) => pattern.test(line));

/**
 * The errors and warnings in a compiler's output, every other line ignored. None at all when some error has no file to
 * list it under, because the card would then hide it.
 */
export function problemsFrom(output: string): ProblemsCard | undefined {
  const lines = output.split('\n').map((line) => line.slice(0, MAX_LINE));
  if (lines.some(isUnlocatedError)) return undefined;
  const found = lines.map(problemIn);
  if (found.includes('unlisted')) return undefined;
  const items = found.filter((item): item is Problem => typeof item === 'object');
  // swift build can print one error twice.
  const distinct = [...new Map(items.map((item) => [JSON.stringify(item), item])).values()];
  return distinct.length ? buildProblemsCard({ items: distinct }) : undefined;
}

/** Problems for a command's output: after a failure, only a card that shows an error says why. */
function commandProblems(output: string, failed: boolean): ProblemsCard | undefined {
  const card = problemsFrom(output);
  return failed && !card?.items.some((item) => item.severity === 'error') ? undefined : card;
}

// ── what the command does ───────────────────────────────────────────────────

/**
 * Programs whose output is what they were given to read, so an error in it is a quotation. `test` is left out: behind a
 * wrapper with an option the parser does not know, the last word of `make test` would count as it.
 */
const READERS = new Set(
  'cat head tail less more bat sed awk grep rg find ls echo printf jq curl cd sort uniq cut tr wc tee nl column pwd true [ export sleep'.split(
    ' ',
  ),
);
const GIT_READERS = new Set(['show', 'diff', 'log', 'grep', 'blame', 'status']);

/** A shell given its script (`sh -c 'cat x'`) counts as a reader: the script's own commands are judged. */
function isReader(argv: string[]): boolean {
  if (embeddedScripts(argv).length > 0) return true;
  const git = gitSubcommand(argv);
  if (!git) return READERS.has(basename(argv[0] ?? ''));
  return GIT_READERS.has(git.subcommand) || (git.subcommand === 'stash' && git.args[0] === 'show');
}

/** The parser lists `for f in *` as a command named `f`: it runs nothing, the loop's body does. */
const isLoopHeader = (argv: string[], command: string) => argv[1] === 'in' && command.includes(`for ${argv[0]} in`);

/**
 * Whether every command on the line only reads or searches. A wrapped command (`timeout 5 cat x`) counts by any of
 * its forms. True for a line too long to read or with no command in it.
 */
function onlyReads(command: string): boolean {
  if (command.length > MAX_COMMAND) return true;
  const { commands } = parseShellLine(command);
  const readers = new Set(
    commands.filter((c) => isReader(c.argv) || isLoopHeader(c.argv, command)).map((c) => c.invocation),
  );
  return commands.every((c) => readers.has(c.invocation));
}

// ── git log ─────────────────────────────────────────────────────────────────

/** The two shapes read: a line per commit, or `commit`/`Author:`/`Date:` records. */
type LogForm = 'oneline' | 'records';

/** The `--pretty` values whose output is one of those shapes. */
const FORMS = new Map<string, LogForm>([
  ['oneline', 'oneline'],
  ['format:%h %s', 'oneline'],
  ['format:%H %s', 'oneline'],
  ['tformat:%h %s', 'oneline'],
  ['tformat:%H %s', 'oneline'],
  ['%h %s', 'oneline'],
  ['%H %s', 'oneline'],
  ['medium', 'records'],
  ['short', 'records'],
]);

/** Whether a word is `--format` or `--pretty`, written out or abbreviated as git allows. */
const isFormatOption = (name: string) =>
  (name.length >= 4 && '--format'.startsWith(name)) || (name.length >= 4 && '--pretty'.startsWith(name));

/** The shape one `git log`'s arguments ask for (the last one wins), or undefined for one quail does not read. */
function formOf(args: string[]): LogForm | undefined {
  let form: LogForm | undefined = 'records';
  for (const arg of args) {
    if (arg === '--') break;
    const [name, value] = arg.split(/=(.*)/s);
    if (name === '--oneline') form = 'oneline';
    else if (arg === '--pretty') form = 'records';
    else if (isFormatOption(name)) form = FORMS.get(value ?? '');
  }
  return form;
}

/** The shape the line's `git log` prints, or undefined when it runs none, or two that differ. */
function logForm(command: string): LogForm | undefined {
  if (command.length > MAX_COMMAND) return undefined;
  const logs = parseShellLine(command).commands.flatMap(({ argv }) => {
    const git = gitSubcommand(argv);
    return git?.subcommand === 'log' ? [formOf(git.args)] : [];
  });
  return new Set(logs).size === 1 ? logs[0] : undefined;
}

interface Commit {
  hash: string;
  subject: string;
  author?: string;
  date?: string;
}

const ONELINE = /^([0-9a-f]{7,40}) (\S.*)$/s;

/** Every non-empty line as a commit, or undefined when one is something else. */
function onelineCommits(lines: string[]): Commit[] | undefined {
  const commits: Commit[] = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    const match = ONELINE.exec(line);
    if (!match) return undefined;
    commits.push({ hash: match[1], subject: match[2] });
  }
  return commits;
}

const COMMIT = /^commit ([0-9a-f]{7,40})(?: (\(.*\)))?$/s;

/**
 * The record that starts at `from`: its headers, a blank line and an indented message. Also where the next one
 * starts. Undefined for anything else, so a `--stat`, a patch or a record cut short gives no card.
 */
function recordAt(lines: string[], from: number): { commit: Commit; next: number } | undefined {
  const head = COMMIT.exec(lines[from]);
  if (!head) return undefined;
  let at = from + 1;
  if (lines[at]?.startsWith('Merge: ')) at++;
  if (!lines[at]?.startsWith('Author: ')) return undefined;
  const author = lines[at++].slice('Author: '.length).trim();
  const date = lines[at]?.startsWith('Date: ') ? lines[at++].slice('Date: '.length).trim() : undefined;
  if (lines[at++] !== '' || !lines[at]?.startsWith('    ')) return undefined;
  const first = lines[at].trim();
  while (lines[at]?.startsWith('    ')) at++;
  while (lines[at] === '') at++;
  const subject = first && head[2] ? `${head[2]} ${first}` : first;
  return subject ? { commit: { hash: head[1], subject, author, date }, next: at } : undefined;
}

/** The output as whole records, or undefined when any part of it is not one. */
function recordCommits(lines: string[]): Commit[] | undefined {
  const commits: Commit[] = [];
  let at = 0;
  while (at < lines.length) {
    const record = recordAt(lines, at);
    if (!record) return undefined;
    commits.push(record.commit);
    at = record.next;
  }
  return commits;
}

const COLUMNS = [
  ['Commit', 'hash'],
  ['Subject', 'subject'],
  ['Author', 'author'],
  ['Date', 'date'],
] as const;

/** A table of the commits, with a column only for what every one of them has. */
function commitTable(commits: Commit[]): TableCard | undefined {
  const shown = COLUMNS.filter(([, key]) => commits.every((c) => c[key] !== undefined));
  return buildTableCard({
    columns: shown.map(([label]) => label),
    rows: commits.map((c) => shown.map(([, key]) => c[key])),
  });
}

/** `git log`'s output as a table, when the command runs it and every line of the output is part of a commit. */
export function gitLogTable(command: string, output: string): TableCard | undefined {
  const form = logForm(command);
  if (!form) return undefined;
  const lines = output.trim().split('\n');
  const commits = form === 'oneline' ? onelineCommits(lines) : recordCommits(lines);
  return commits?.length ? commitTable(commits) : undefined;
}

// ── JSON ────────────────────────────────────────────────────────────────────

/** Whether a table of this value would show all of it: it is the array, or an object holding nothing else. */
const isOnlyRows = (value: unknown) =>
  Array.isArray(value) ||
  (Object.keys(value as object).length === 1 && Array.isArray(Object.values(value as object)[0]));

/** Output that is one JSON array or object: a table when it is only rows, else a tree when it fits one. */
export function jsonCard(output: string): CardDisplay | undefined {
  const text = output.trim();
  if (text.length > MAX_JSON || (text[0] !== '[' && text[0] !== '{')) return undefined;
  try {
    const value: unknown = JSON.parse(text);
    return (isOnlyRows(value) ? tableFromJson(value) : undefined) ?? buildJsonCard(text);
  } catch {
    return undefined;
  }
}

/** The card for a finished command's output, trying the narrowest shape first. `failed`: the call is an error. */
export function outputCard(command: string, output: string, failed: boolean): CardDisplay | undefined {
  try {
    if (output.length > MAX_OUTPUT) return undefined;
    const plain = normalizeText(output);
    const problems = onlyReads(command) ? undefined : commandProblems(plain, failed);
    return problems ?? gitLogTable(command, plain) ?? jsonCard(plain);
  } catch {
    return undefined;
  }
}
