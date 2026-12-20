import { type Question, SOMETHING_ELSE } from '../interaction/question';

/**
 * The picking logic of the terminal's question box (src/ui/question.tsx), kept apart from Ink so a test can call it:
 * which rows the box lists and what a key does on them. A question comes from the model's ask_user call and rides
 * the approval route, but none of an approval's keys (y, n, e) mean anything here.
 */

/** The rows the box lists: the options, then SOMETHING_ELSE, which opens a text box for the user's own answer. */
export function questionRows(q: Question): string[] {
  return [...q.options, SOMETHING_ELSE];
}

/** The line under the rows that names the keys. A question holds at most 6 options, so every row has a digit. */
export function questionHint(q: Question): string {
  return `↑↓ or 1–${questionRows(q).length} to pick · enter · esc to skip`;
}

/**
 * What a key does on the list: `move` selects that row (0-based), `pick` answers with that option (1-based, as the
 * answer counts them), `other` opens the text box and `skip` leaves the question unanswered.
 */
export type QuestionAction = { move: number } | { pick: number } | { other: true } | { skip: true };

/** The parts of an Ink key the list reads. */
export interface ListKey {
  upArrow?: boolean;
  downArrow?: boolean;
  return?: boolean;
  escape?: boolean;
}

/** Choosing a row: an option answers, the last row opens the text box. */
function choose(row: number, q: Question): QuestionAction {
  return row < q.options.length ? { pick: row + 1 } : { other: true };
}

/**
 * What a key does on the list; undefined when it does nothing. `sel` is the selected row (0-based). The arrows wrap
 * at both ends, Enter chooses the selected row, a digit chooses the row it numbers, and Esc skips. Whether a key
 * came too soon after the box appeared to count as an answer is the caller's to decide (canAnswerApproval).
 */
export function questionAction(input: string, key: ListKey, sel: number, q: Question): QuestionAction | undefined {
  const rows = q.options.length + 1;
  if (key.upArrow) return { move: (sel - 1 + rows) % rows };
  if (key.downArrow) return { move: (sel + 1) % rows };
  if (key.return) return choose(sel, q);
  if (key.escape) return { skip: true };
  if (/^[1-9]$/.test(input) && Number(input) <= rows) return choose(Number(input) - 1, q);
  return undefined;
}
