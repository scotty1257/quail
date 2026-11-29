import { createTwoFilesPatch } from 'diff';
import { type Conflict, type FileSide, isBinary, MAX_DIFF_BYTES } from '../fileside';
import { renderDiff } from './diffview';
import { canAnswerApproval } from './typeahead';

/** What the user chose in the conflict dialog. Cancel is first and the default: nothing is written without a choice. */
export type ConflictChoice = 'cancel' | 'skip' | 'overwrite';

export interface ConflictOption {
  label: string;
  value: ConflictChoice;
}

/**
 * The question /undo or /rewind asks before overwriting changes made outside quail: a title, the coloured diff of
 * what would be lost, and the choices. `onChoose` gets 'cancel' for esc and ctrl+c too.
 */
export interface ConflictPrompt {
  title: string;
  preview: string;
  options: ConflictOption[];
  onChoose: (c: ConflictChoice) => void;
}

/**
 * The dialog's choices, Cancel first. `skip` is offered only where it means something different from cancelling:
 * /rewind can restore the other files and the conversation, while /undo has a single file.
 */
export function conflictOptions(o: { cancel?: string; skip?: string; overwrite: string }): ConflictOption[] {
  return [
    { label: o.cancel ?? 'Cancel — change nothing', value: 'cancel' },
    ...(o.skip ? [{ label: o.skip, value: 'skip' as const }] : []),
    { label: o.overwrite, value: 'overwrite' },
  ];
}

/** The dialog's selected option and the first preview row shown. */
export interface ConflictState {
  sel: number;
  offset: number;
}

/** The parts of an Ink key the dialog reads. */
export interface ConflictKey {
  upArrow?: boolean;
  downArrow?: boolean;
  pageUp?: boolean;
  pageDown?: boolean;
  shift?: boolean;
  return?: boolean;
  escape?: boolean;
  ctrl?: boolean;
  meta?: boolean;
}

/**
 * One key press in the conflict dialog: a new state, or the index of the option chosen. The preview scrolls like the
 * approval dialog's (PgUp/PgDn, shift+arrows) when its `rows` don't fit in `fit`. Esc picks Cancel at any time; any
 * other answer waits out the type-ahead grace (`ms` since the dialog appeared), so keys typed for the prompt can't
 * overwrite anything.
 */
export function conflictKey(
  state: ConflictState,
  input: string,
  key: ConflictKey,
  o: { options: number; rows: number; fit: number; ms: number },
): { state: ConflictState } | { choose: number } {
  const scrolls = o.rows > o.fit;
  const scroll = (d: number) => ({
    state: { ...state, offset: Math.max(0, Math.min(state.offset + d, o.rows - (o.fit - 1))) },
  });
  if (scrolls && (key.pageUp || key.pageDown)) return scroll(key.pageUp ? -(o.fit - 2) : o.fit - 2);
  if (scrolls && key.shift && (key.upArrow || key.downArrow)) return scroll(key.upArrow ? -1 : 1);
  if (key.upArrow) return { state: { ...state, sel: (state.sel - 1 + o.options) % o.options } };
  if (key.downArrow) return { state: { ...state, sel: (state.sel + 1) % o.options } };
  if (key.escape) return { choose: 0 };
  if (!canAnswerApproval(key, o.ms)) return { state };
  if (key.return) return { choose: state.sel };
  if (/^[1-9]$/.test(input) && Number(input) <= o.options) return { choose: Number(input) - 1 };
  return { state };
}

/** A side as diffable text: '' for a missing file, undefined when it isn't text. */
function textOf(side: FileSide): string | undefined {
  if (side.kind === 'missing') return '';
  if (side.kind === 'file' && !tooLarge(side) && !isBinary(side.bytes)) return side.bytes.toString('utf8');
  return undefined;
}

/** A side over the diff limit: one never read (`large`), or a file /undo holds in memory anyway. */
const tooLarge = (side: FileSide) =>
  side.kind === 'large' || (side.kind === 'file' && side.bytes.length > MAX_DIFF_BYTES);

/** A side's size in MB for the "too large" note. */
const megabytes = (side: FileSide) =>
  Math.round((side.kind === 'large' ? side.size : side.kind === 'file' ? side.bytes.length : 0) / 1024 / 1024);

/** What happened to a path, in words, when a diff of its lines doesn't say it. */
function conflictNotes({ now, restored }: Conflict): string[] {
  const notes: string[] = [];
  if (now.kind === 'missing') notes.push('deleted since; this puts it back');
  else if (now.kind === 'directory') notes.push('a directory now; this replaces it');
  else if (now.kind === 'symlink') notes.push(`a symlink now (→ ${now.target}); this replaces the link`);
  else if (now.kind === 'other') notes.push('no longer a regular file; this replaces it');
  if (restored.kind === 'missing' && now.kind !== 'missing') notes.push('would be deleted');
  else if (restored.kind === 'directory') notes.push('would become a directory');
  else if (restored.kind === 'symlink') notes.push(`would become a symlink (→ ${restored.target})`);
  const large = [now, restored].find(tooLarge);
  if (large) notes.push(`too large to diff (${megabytes(large)} MB)`);
  else if ([now, restored].some((s) => s.kind === 'file' && isBinary(s.bytes))) notes.push('binary file changed');
  return notes;
}

/**
 * One conflict as a git-style patch from what is on disk now to what would be written: removed lines are the ones
 * the user would lose. Binary files, links and folders get a line saying what changed instead of a diff.
 */
export function conflictPatch(c: Conflict): string {
  const head = `diff --git a/${c.path} b/${c.path}`;
  const notes = conflictNotes(c).map((n) => `  ${n}`);
  const before = textOf(c.now);
  const after = textOf(c.restored);
  if (before === undefined || after === undefined) return [head, ...notes].join('\n');
  const patch = createTwoFilesPatch(`a/${c.path}`, `b/${c.path}`, before, after, '', '', { context: 3 });
  const body = patch.split('\n').filter((l) => !l.startsWith('====='));
  return [head, ...notes, ...body].join('\n').trimEnd();
}

/** Every conflict in one coloured diff, the dialog's preview. Nothing is cut: the dialog scrolls. */
export function renderConflicts(cs: Conflict[], cwd?: string): string {
  return renderDiff(cs.map(conflictPatch).join('\n'), 100_000, cwd);
}
