import type { Conflict } from '../git/fileside';
import { conflictPatch } from '../interaction/conflictpatch';
import { renderDiff } from './diffview';
import { canAnswerApproval } from './typeahead';

export { conflictPatch };

/**
 * What the user chose in the dialog: the value of an option. The first one is the default, which Enter and Esc take, so it
 * always changes nothing: `cancel` of /undo and /rewind, and Not now of /assistant.
 */
export type ConflictChoice = string;

export interface ConflictOption {
  label: string;
  value: ConflictChoice;
}

/**
 * The question /undo or /rewind asks before overwriting changes made outside quail: a title, the coloured diff of
 * what would be lost, and the choices. /assistant asks in the same box, with the text of a card. `onChoose` gets the
 * first option for esc, and 'cancel' for ctrl+c.
 */
export interface ConflictPrompt {
  title: string;
  /** Made safe to draw by whoever asks: renderDiff's colours have to stay. */
  preview: string;
  /** The preview is a diff, so the line that says what its colours mean stands over it. */
  isDiff?: boolean;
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
    ...(o.skip ? [{ label: o.skip, value: 'skip' }] : []),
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
  const last = o.rows - (o.fit - 1);
  // From the last offset at most: after the window grew the one kept may be past it.
  const scroll = (d: number) => ({
    state: { ...state, offset: Math.max(0, Math.min(Math.min(state.offset, last) + d, last)) },
  });
  const page = Math.max(1, o.fit - 2);
  if (scrolls && (key.pageUp || key.pageDown)) return scroll(key.pageUp ? -page : page);
  if (scrolls && key.shift && (key.upArrow || key.downArrow)) return scroll(key.upArrow ? -1 : 1);
  if (key.upArrow) return { state: { ...state, sel: (state.sel - 1 + o.options) % o.options } };
  if (key.downArrow) return { state: { ...state, sel: (state.sel + 1) % o.options } };
  if (key.escape) return { choose: 0 };
  if (!canAnswerApproval(key, o.ms)) return { state };
  if (key.return) return { choose: state.sel };
  if (/^[1-9]$/.test(input) && Number(input) <= o.options) return { choose: Number(input) - 1 };
  return { state };
}

/** Every conflict in one coloured diff, the dialog's preview. Nothing is cut: the dialog scrolls. */
export function renderConflicts(cs: Conflict[], cwd?: string): string {
  return renderDiff(cs.map(conflictPatch).join('\n'), 100_000, cwd);
}
