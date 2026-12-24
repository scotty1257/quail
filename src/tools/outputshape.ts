/**
 * The card for command output with a shape quail knows: compiler problems, `git log` or JSON. Display only: the model
 * reads the same bytes with or without it. A detector must never break or slow a command, so the work is bounded
 * before anything is parsed, every pattern is linear, and any doubt or exception means no card and the plain row.
 */

import type { CardDisplay, Problem, ProblemsCard, TableCard } from '../interaction/card';
import { buildJsonCard, buildProblemsCard, buildTableCard, tableFromJson } from '../interaction/card';
import { normalizeText } from '../util/text';
import { gitSubcommand } from './classify';
import { parseShellLine } from './shellwords';

/**
 * Longer output gets no card. run_command drops the head of output past 2,000,000 characters and keeps about the last
 * 1,000,000, so staying under that also means no card is ever made from cut output and claims to be whole.
 */
const MAX_OUTPUT = 900_000;
/** The longest JSON parsed at all. A table of rows can come from far more text than a tree card holds. */
const MAX_JSON = 262_144;
/** How much of one line is matched: far past what a card shows of a message. */
const MAX_LINE = 4000;
/** The longest command read for `git log`. */
const MAX_COMMAND = 10_000;

// ── compiler problems ───────────────────────────────────────────────────────

/** tsc, plain: `src/a.ts(12,5): error TS2345: …`. */
const TSC_PLAIN = /^(.+?)\((\d+),(\d+)\): (error|warning) (TS\d+): (.*)$/s;
/** tsc, pretty: `src/a.ts:12:5 - error TS2345: …`. */
const TSC_PRETTY = /^(.+?):(\d+):(\d+) - (error|warning) (TS\d+): (.*)$/s;
/** gcc, clang, swiftc and rustc's short form: `a.c:12:5: error: …`, `a.rs:1:2: error[E0308]: …`. Not notes. */
const COLON = /^(.+?):(\d+):(\d+): (?:fatal )?(error|warning)(?:\[(\w+)\])?: (.*)$/s;

/**
 * Whether a match names a source file: it ends in an extension and starts like a path. That keeps out timestamps,
 * indented quotations, JSON and a commit's hash and subject, all of which can hold `…:1:2: error:`.
 */
const isSourceFile = (file: string) => /\.[A-Za-z][\w+]{0,11}$/.test(file) && !/^([\s"'{[]|[0-9a-f]{7,40} )/.test(file);

/** The problem one line reports. */
function problemIn(line: string): Problem | undefined {
  const match = TSC_PLAIN.exec(line) ?? TSC_PRETTY.exec(line) ?? COLON.exec(line);
  if (!match) return undefined;
  const [, file, row, column, severity, code, message] = match;
  if (!isSourceFile(file)) return undefined;
  return { file, line: Number(row), column: Number(column), severity: severity as Problem['severity'], code, message };
}

/** The errors and warnings in a compiler's output, every other line ignored. */
export function problemsFrom(output: string): ProblemsCard | undefined {
  const items = output.split('\n').flatMap((line) => problemIn(line.slice(0, MAX_LINE)) ?? []);
  return items.length ? buildProblemsCard({ items }) : undefined;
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

/** Output that is one JSON array or object: a table when it is rows, else a tree when it fits one. */
export function jsonCard(output: string): CardDisplay | undefined {
  const text = output.trim();
  if (text.length > MAX_JSON || (text[0] !== '[' && text[0] !== '{')) return undefined;
  try {
    return tableFromJson(JSON.parse(text)) ?? buildJsonCard(text);
  } catch {
    return undefined;
  }
}

/** The card for a finished command's output, trying the narrowest shape first. */
export function outputCard(command: string, output: string): CardDisplay | undefined {
  try {
    if (output.length > MAX_OUTPUT) return undefined;
    const plain = normalizeText(output);
    return problemsFrom(plain) ?? gitLogTable(command, plain) ?? jsonCard(plain);
  } catch {
    return undefined;
  }
}
