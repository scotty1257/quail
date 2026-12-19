import type { Block } from '../../src/interaction/blocks';
import { editedPath } from './activity';

/**
 * What the transcript works out about a turn's tool steps, from the blocks alone: each step's kind, which gives its
 * mark on the turn's timeline an icon and a colour, and the files the turn's edits changed, drawn as chips under its
 * steps that open the Changes pane at each file.
 */

type ToolBlock = Extract<Block, { kind: 'tool' }>;

/**
 * What a step does, as its mark shows it: reading (a file), searching (a magnifier), running a command (a terminal)
 * or editing (a pencil). Every other tool, quail's own or an MCP server's, is `other`, with a neutral mark.
 */
export type StepKind = 'read' | 'search' | 'run' | 'edit' | 'other';

const KINDS: Readonly<Record<string, StepKind>> = {
  read_file: 'read',
  list_dir: 'read',
  fetch_url: 'read',
  api_docs: 'read',
  grep: 'search',
  web_search: 'search',
  code_nav: 'search',
  run_command: 'run',
  // The automatic check after an edit runs the project's command, and jobs reads and stops background ones.
  check: 'run',
  jobs: 'run',
  edit_file: 'edit',
  write_file: 'edit',
};

/** A tool's step kind, by its name. */
export const stepKind = (name: string): StepKind => KINDS[name] ?? 'other';

/** The lines an edit reported adding and removing. */
export interface LineCounts {
  added: number;
  removed: number;
}

/** The terminal's colour codes: an engine with a terminal behind it colours edit_file's counts (src/tools/edit.ts). */
const SGR = /\x1b\[[0-9;]*m/g;

/**
 * The counts in an edit's summary: edit_file's and write_file's `+12 -3`, or write_file's `created, 40 lines` for a
 * new file, before any ` · 1 error` a failed check after the edit added (src/agent/feedback.ts). Undefined for any
 * other summary, and for `earlier`, which is all a call reopened from a save reports: the saved conversation does not
 * keep what a tool said (src/interaction/replay.ts).
 */
export function editCounts(summary: string | undefined): LineCounts | undefined {
  const plain = editSaid(summary);
  const changed = /^\+(\d+) -(\d+)$/.exec(plain);
  if (changed) return { added: Number(changed[1]), removed: Number(changed[2]) };
  const created = CREATED.exec(plain);
  return created ? { added: Number(created[1]), removed: 0 } : undefined;
}

/** What an edit's summary says of the change itself: without the terminal's colours or a failed check's note. */
const editSaid = (summary: string | undefined): string => summary?.replace(SGR, '').split(' · ')[0].trim() ?? '';

/** write_file's summary for a file that wasn't there. */
const CREATED = /^created, (\d+) lines?$/;

/**
 * A file a turn changed. `name` is what its chip shows: the file's name, or as much of its path as tells it from
 * another changed file of the same name. `counts` are the lines its edits reported, summed call by call, and undefined
 * when any of them reported none. Summed, not net: a line one edit added and the next removed counts in both, where
 * the Changes pane, comparing the files, counts neither. `created` is set when the turn's first change to it was the
 * write that created it. `label` names the chip for a screen reader (changeLabel).
 */
export interface FileChange {
  path: string;
  name: string;
  counts?: LineCounts;
  created?: true;
  label: string;
}

const EDITS: ReadonlySet<string> = new Set(['edit_file', 'write_file']);

/**
 * The files a turn's calls changed, in the order first changed, each once. Only quail's own file tools say which file
 * they changed and by how much; a call that failed, was declined or still runs changed nothing yet, nor did an edit
 * sent again that was already in the file ("already applied", src/tools/edit.ts). One that left a failed check (a
 * warning) made its change. What a command or a subagent changed is the Changes pane's to show.
 */
export function turnChanges(calls: readonly ToolBlock[]): FileChange[] {
  // Each file's counts so far; undefined once one of its calls reported none.
  const files = new Map<string, LineCounts | undefined>();
  const created = new Set<string>();
  for (const call of calls) {
    if (!changedAFile(call)) continue;
    const path = editedPath(call.label);
    if (!files.has(path) && CREATED.test(editSaid(call.summary))) created.add(path);
    const before = files.has(path) ? files.get(path) : { added: 0, removed: 0 };
    const counts = editCounts(call.summary);
    files.set(path, before && counts ? sum(before, counts) : undefined);
  }
  const paths = [...files.keys()];
  return paths.map((path) => {
    const counts = files.get(path);
    const name = shortName(path, paths);
    const made = created.has(path) ? { created: true as const } : {};
    return { path, name, ...(counts ? { counts } : {}), ...made, label: changeLabel(name, counts) };
  });
}

/** Whether a call is a finished edit or write that changed its file. */
const changedAFile = (call: ToolBlock): boolean =>
  EDITS.has(call.name) && (call.state === 'done' || call.state === 'warning') && call.summary !== ALREADY_APPLIED;

/** edit_file's summary for an edit already in the file, which it leaves as it was. */
const ALREADY_APPLIED = 'already applied';

const sum = (a: LineCounts, b: LineCounts): LineCounts => ({
  added: a.added + b.added,
  removed: a.removed + b.removed,
});

/**
 * The fewest last parts of `path` that no other of `paths` ends with: `parser.ts`, or `src/parser.ts` beside a
 * `test/parser.ts`. A path that is all the end of another (`src/a.ts` beside `web/src/a.ts`) is named whole.
 */
function shortName(path: string, paths: readonly string[]): string {
  const parts = path.split('/');
  const others = paths.filter((p) => p !== path);
  for (let n = 1; n < parts.length; n++) {
    const name = parts.slice(-n).join('/');
    if (!others.some((p) => p === name || p.endsWith(`/${name}`))) return name;
  }
  return path;
}

const lines = (n: number) => `${n} ${n === 1 ? 'line' : 'lines'}`;

/**
 * A chip's name for a screen reader: the file, what changed in words, then what pressing it does ("parser.ts, 12
 * lines added, 3 removed, open in Changes"). A file with no counts is named and offered alone.
 */
export function changeLabel(name: string, counts: LineCounts | undefined): string {
  if (!counts) return `${name}, open in Changes`;
  const added = counts.added === 0 ? 'no lines added' : `${lines(counts.added)} added`;
  const removed = counts.removed === 0 ? 'none removed' : `${counts.removed} removed`;
  return `${name}, ${added}, ${removed}, open in Changes`;
}
