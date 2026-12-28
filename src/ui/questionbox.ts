import wrapAnsi from 'wrap-ansi';
import type { ApprovalAnswer } from '../agent/events';
import { type Question, SOMETHING_ELSE } from '../interaction/question';
import { displayText } from '../util/text';
import { truncateEnd } from './graphemes';

/**
 * The logic of the terminal's question box (src/ui/question.tsx), kept apart from Ink so a test can call it: which
 * rows the box lists, what a key does on them, and how its words are fitted to the rows the screen has. A question
 * comes from the model's ask_user call and rides the approval route, but none of an approval's keys (y, n, e) mean
 * anything here.
 */

/**
 * What is ticked in a question that takes several options. One that takes a single option has NO_TICKS throughout, so
 * whatever is asked about a row takes the ticks as an extra that such a question leaves out.
 */
export interface Ticks {
  /** The ticked rows (0-based), in the order of the list. */
  rows: readonly number[];
  /** The user's own words, '' before there are any. They stay when their row is unticked, but only count while it is. */
  words: string;
}

export const NO_TICKS: Ticks = { rows: [], words: '' };

/** The row under the options, which SOMETHING_ELSE and then the user's own words stand in (0-based). */
const ownRow = (q: Question): number => q.options.length;

/** `ticks` with `row` ticked, or unticked if it was. */
export function toggled(ticks: Ticks, row: number): Ticks {
  const rows = ticks.rows.includes(row) ? ticks.rows.filter((r) => r !== row) : [...ticks.rows, row];
  return { ...ticks, rows: rows.sort((a, b) => a - b) };
}

/** `ticks` with `words` as the user's own, and their row ticked. */
export function withWords(ticks: Ticks, q: Question, words: string): Ticks {
  const row = ownRow(q);
  return { ...(ticks.rows.includes(row) ? ticks : toggled(ticks, row)), words };
}

/**
 * The answer that sends `ticks`; undefined while nothing is ticked. Words with no option beside them go as `feedback`,
 * as they do for a question that takes one option, so each answer has one form.
 */
export function ticksAnswer(q: Question, ticks: Ticks): ApprovalAnswer | undefined {
  const options = ticks.rows.filter((row) => row < ownRow(q)).map((row) => row + 1);
  const words = ticks.rows.includes(ownRow(q)) ? ticks.words : '';
  if (options.length) return { picks: { options, ...(words ? { words } : {}) } };
  return words ? { feedback: words } : undefined;
}

/** The mark before a row's words. BOX.markColumns is its width. */
export const tickMark = (ticks: Ticks, row: number): string => (ticks.rows.includes(row) ? '[x] ' : '[ ] ');

/**
 * The rows the box lists: the options, then SOMETHING_ELSE, which opens a text box for the user's own answer. While
 * that row is ticked it shows the words typed there, as one line.
 */
export function questionRows(q: Question, ticks: Ticks = NO_TICKS): string[] {
  const words = ticks.rows.includes(ownRow(q)) ? displayText(ticks.words).replace(/\s+/g, ' ').trim() : '';
  return [...q.options, words || SOMETHING_ELSE];
}

/**
 * The line under the rows that names the keys. A question holds at most 6 options, so every row has a digit. Where
 * several can be ticked, Enter is one of them only once it does something: `canSend`.
 */
export function questionHint(q: Question, canSend = false): string {
  const digits = `1–${questionRows(q).length}`;
  if (!q.multiple) return `↑↓ or ${digits} to pick · enter · esc to skip`;
  const send = canSend ? 'enter to send · ' : '';
  return `↑↓ to move · space or ${digits} to tick · ${send}esc to skip`;
}

/**
 * What a key does on the list: `move` selects that row (0-based), `pick` answers with that option (1-based, as the
 * answer counts them), `other` opens the text box and `skip` leaves the question unanswered. Where several options can
 * be ticked, `toggle` ticks or unticks that row (0-based) and `send` answers with what is ticked.
 */
export type QuestionAction =
  | { move: number }
  | { pick: number }
  | { toggle: number }
  | { other: true }
  | { send: true }
  | { skip: true };

/** The parts of an Ink key the list reads. */
export interface ListKey {
  upArrow?: boolean;
  downArrow?: boolean;
  return?: boolean;
  escape?: boolean;
}

/**
 * Choosing a row: an option answers, or is ticked where several can be. The last row opens the text box; ticked, it is
 * unticked first, like any other.
 */
function choose(row: number, q: Question, ticks: Ticks): QuestionAction {
  if (row === ownRow(q) && !ticks.rows.includes(row)) return { other: true };
  return q.multiple ? { toggle: row } : { pick: row + 1 };
}

/**
 * What a key does on the list; undefined when it does nothing. `sel` is the selected row (0-based). The arrows wrap
 * at both ends, Enter chooses the selected row, a digit chooses the row it numbers, and Esc skips. Where several
 * options can be ticked, Space chooses the selected row and Enter sends, once there is something to send. Whether a
 * key came too soon after the box appeared to count as an answer is the caller's to decide (canAnswerApproval).
 */
export function questionAction(
  input: string,
  key: ListKey,
  sel: number,
  q: Question,
  ticks: Ticks = NO_TICKS,
): QuestionAction | undefined {
  const rows = q.options.length + 1;
  if (key.upArrow) return { move: (sel - 1 + rows) % rows };
  if (key.downArrow) return { move: (sel + 1) % rows };
  if (key.return && q.multiple) return ticks.rows.length ? { send: true } : undefined;
  if (key.return || (q.multiple && input === ' ')) return choose(sel, q, ticks);
  if (key.escape) return { skip: true };
  if (/^[1-9]$/.test(input) && Number(input) <= rows) return choose(Number(input) - 1, q, ticks);
  return undefined;
}

/** A read that holds only keys which act on a list with ticks. */
const LIST_KEYS = /^[ 1-9\r]+$/;

/**
 * One read of the terminal as the keys of the list that are in it. Ink hands keys that arrive together on as one piece
 * of text, so Space and Enter pressed quickly ticked nothing and sent nothing. The same key several times over is one
 * press: that is how a key held down arrives in a busy moment.
 *
 * Text with anything else in it stays in one piece, which does nothing: it was meant for the prompt. A question that
 * takes one option gets every read as it came: one key answers it, so two together were not meant for it.
 */
export function keysInRead<K extends ListKey>(input: string, key: K, q: Question): { input: string; key: K }[] {
  if (!q.multiple || input.length < 2 || !LIST_KEYS.test(input)) return [{ input, key }];
  return [...input]
    .filter((char, k) => char !== input[k - 1])
    .map((char) => ({ input: char, key: char === '\r' ? { ...key, return: true } : key }));
}

/** The line over the text box that "Something else" opens: what Enter does there, which is not to send several ticks. */
export function typeHint(q: Question): string {
  return `Type your answer, then press enter ${q.multiple ? 'to add it ' : ''}(esc to go back)`;
}

/** What the box draws around its words, which the fit must leave room for. */
export const BOX = {
  /** Columns the left bar and the padding on both sides take. */
  edgeColumns: 3,
  /** Columns the cursor and the number take before an option: "❯ 1. ". */
  markerColumns: 5,
  /** Columns the mark after them takes where several options can be ticked: "[x] ". */
  markColumns: 4,
  /** The blank row above the question and the one under the last line, in a box that has the rows for them. */
  paddingRows: 2,
  /** The text box holding one line: its own padding above and below it. */
  textBoxRows: 3,
} as const;

/**
 * `text` wrapped at words to `width` columns, as the rows it takes. Given `max`, it takes no more rows than that: the
 * last one then carries on to the edge and ends with an ellipsis.
 */
export function wrappedLines(text: string, width: number, max = Number.POSITIVE_INFINITY): string[] {
  const lines = wrapAnsi(text, width, { hard: true, trim: true }).split('\n');
  if (lines.length <= max) return lines;
  const kept = Math.max(1, max);
  return [...lines.slice(0, kept - 1), truncateEnd(lines.slice(kept - 1).join(' '), width)];
}

/** A panel's keys in one line, with a dot between; in a narrow window on more lines, which break between two keys. */
export function wrappedKeys(keys: string[], width: number): string[] {
  const unbroken = keys.map((k) => k.replaceAll(' ', '\u00a0')).join('\u00a0· ');
  return wrappedLines(unbroken, width).map((line) => line.replaceAll('\u00a0', ' '));
}

/**
 * Each row of the list in full, as its lines in a box `width` columns wide. The user's own words take one line however
 * long they are: they know what they typed, and a page pasted there would leave the options no room.
 */
function fullRows(q: Question, width: number, ticks: Ticks): string[][] {
  const areWords = (row: number) => row === ownRow(q) && ticks.rows.includes(row);
  return questionRows(q, ticks).map((text, row) =>
    wrappedLines(text, rowColumns(q, width), areWords(row) ? 1 : undefined),
  );
}

/** The columns a row's words have in a box `width` columns wide. */
function rowColumns(q: Question, width: number): number {
  return Math.max(1, width - BOX.edgeColumns - BOX.markerColumns - (q.multiple ? BOX.markColumns : 0));
}

/** The box's words as the screen rows they are drawn on: the question, then each row of the list. */
export interface QuestionLayout {
  title: string[];
  /** The rows of the list, each as its lines. One without lines is left out, to make room for the text box. */
  rows: string[][];
  /** Whether the box has its blank rows. */
  spaced: boolean;
  /** Whether the line that names the keys shows. */
  hint: boolean;
  /** Rows of text the text box may show before it scrolls. */
  lines: number;
}

/**
 * The question and its rows fitted into a box `width` columns wide (bar and padding included) and at most `maxRows`
 * rows tall, with the selected row `sel` and, while `typing`, the text box under the list.
 *
 * A question may hold six options of 200 characters under 300 of its own, about 28 rows at 80 columns, and a
 * fullscreen terminal draws nothing past its last row: the keys, "Something else" and the text box being typed in
 * were the first to go. So when everything does not fit whole, the blank rows go first, and then every row but the
 * selected one is cut to one line (moving the cursor shows each option in full). Then the line that names the keys
 * goes. If the question and the selected row still need more rows than are left they share them, each cut with an
 * ellipsis and neither below one line. Under a text box the keys stay, and the options that are not being answered go.
 * Then the box is as short as it gets: a question with six options needs eight rows.
 *
 * The keys always get the rows they take once something is ticked, so that a tick never cuts a row being read.
 */
export function questionLayout(
  q: Question,
  o: { sel: number; ticks?: Ticks; typing?: boolean; width: number; maxRows: number },
): QuestionLayout {
  const titleWidth = Math.max(1, o.width - BOX.edgeColumns);
  const rowWidth = rowColumns(q, o.width);
  const texts = questionRows(q, o.ticks);
  const title = wrappedLines(q.text, titleWidth);
  const rows = fullRows(q, o.width, o.ticks ?? NO_TICKS);
  const footer = o.typing
    ? wrappedLines(typeHint(q), titleWidth).length + BOX.textBoxRows
    : wrappedLines(questionHint(q, true), titleWidth).length;
  const room = o.maxRows - footer;
  const spare = room - title.length - rows.reduce((n, lines) => n + lines.length, 0);
  const spaced = spare >= BOX.paddingRows;
  if (spare >= 0) return { title, rows, spaced, hint: true, lines: 1 + spare - (spaced ? BOX.paddingRows : 0) };

  // Each other row takes one line, unless even those don't fit.
  const others = texts.length - 1;
  const isTight = room < others + 2;
  const otherRows = isTight && o.typing ? 0 : 1;
  const selected = rows[o.sel]?.length ?? 1;
  const hint = !!o.typing || room - others >= title.length + selected;
  // That leaves this many for the question and the selected row together. The selected row may take half before the
  // question takes what it needs, and then has whatever the question left.
  const shared = Math.max(2, (hint ? room : o.maxRows) - others * otherRows);
  const titleRows = Math.min(title.length, shared - Math.min(selected, Math.floor(shared / 2)));
  const selectedRows = Math.min(selected, shared - titleRows);
  const fitted = (text: string, k: number) => {
    if (k === o.sel) return wrappedLines(text, rowWidth, selectedRows);
    return otherRows ? wrappedLines(text, rowWidth, 1) : [];
  };
  return { title: wrappedLines(q.text, titleWidth, titleRows), rows: texts.map(fitted), spaced: false, hint, lines: 1 };
}

/** Whether the row `row` is cut in the list as it is drawn in `fit`, so its number can't answer for it yet. */
export function isRowCut(
  q: Question,
  row: number,
  fit: QuestionLayout,
  width: number,
  ticks: Ticks = NO_TICKS,
): boolean {
  return fullRows(q, width, ticks)[row].length > fit.rows[row].length;
}
