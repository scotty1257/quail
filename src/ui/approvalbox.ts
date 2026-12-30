import wrapAnsi from 'wrap-ansi';
import type { ApprovalRequest } from '../agent/session';
import { argsJson } from '../interaction/approvalargs';
import type { ApprovalChoice } from '../interaction/approvals';
import { shownSaid, wrapped } from '../interaction/assistantcard';
import { DIFF_TOOLS, shownPreview } from '../interaction/changepreview';
import { colourDiffLine } from '../tools/edit';
import { headText, inOneLine, tailText, writtenOut } from '../util/text';
import { displayWidth, expandTabs, truncateEnd } from './graphemes';
import { renderMarkdown } from './markdown';
import { wrappedLines } from './questionbox';
import { listFit, PANEL_EDGE, textRows } from './viewport';

/**
 * The logic of the terminal's approval box (src/ui/approval.tsx), kept apart from Ink so a test can call it: what the
 * box says would run, and how that and the words round it are fitted to the rows the screen has. The user approves
 * what they read here, so the question, the reason and the answers always show, and whatever doesn't fit says so.
 */

/**
 * How the box shows what would run: a plan or a change, a command, what an act for the owner would do (`shown`, which
 * takes the place of the arguments and the preview), or the bare arguments of any other tool.
 */
export type PreviewKind = 'preview' | 'command' | 'shown' | 'args';

export function previewKind(req: ApprovalRequest): PreviewKind {
  if (req.tool.name === 'run_command') return 'command';
  if (req.shown) return 'shown';
  return req.tool.name === 'exit_plan' || req.preview ? 'preview' : 'args';
}

/** The columns the padding of the preview's own background takes; bare arguments have none. */
export const PREVIEW_PADDING = 2;

/** What would run, as rows of a box `width` columns wide (its bar and padding included). */
export function previewRows(req: ApprovalRequest, width: number): string[] {
  const kind = previewKind(req);
  const inner = Math.max(1, width - PANEL_EDGE - (kind === 'args' ? 0 : PREVIEW_PADDING));
  // Wrapped further in than each line began, as /assistant wraps a card: other people's words never start a row.
  if (kind === 'shown' && req.shown) return wrapped(shownSaid(req.shown), inner).split('\n');
  const text =
    kind === 'command'
      ? `$ ${expandTabs(writtenOut(String(req.args.command)))}`
      : kind === 'args'
        ? argsJson(req.args, ARGS_SHOWN)
        : req.tool.name === 'exit_plan'
          ? renderMarkdown(String(req.preview ?? req.args.plan ?? ''), inner, { plan: true })
          : changeRows(req.tool.name, String(req.preview));
  return wrapAnsi(text, inner, { hard: true, trim: false }).split('\n');
}

/** A preview's lines, what can't be seen in them written out; a change's in colour by their signs (diffLineKind). */
function changeRows(tool: string, preview: string): string {
  const rows = expandTabs(shownPreview(tool, preview));
  return DIFF_TOOLS.has(tool) ? rows.split('\n').map(colourDiffLine).join('\n') : rows;
}

/** The characters of a call's arguments that the box shows. */
const ARGS_SHOWN = 300;

/** The line under a preview that scrolls: which of its rows show, and the keys. */
export function scrollLine(o: { first: number; shown: number; total: number; width: number }): string {
  const where = `lines ${o.first + 1}–${o.first + o.shown} of ${o.total} · PgUp/PgDn`;
  const line = `── ${where} to scroll ──`;
  return displayWidth(line) <= o.width ? line : truncateEnd(where, o.width);
}

/** The box's words, each as one line of text before wrapping. */
export interface ApprovalWords {
  title: string;
  /**
   * The title is never cut, and takes the rows it needs: an act for the owner names its event or reminder there alone,
   * and a cut name could be said yes to unread.
   */
  titleWhole?: boolean;
  preview: string[];
  /** Why it asks. When the sandbox blocked the command, this is the question too. */
  reasons: string[];
  question?: string;
  /** The answers with the columns their cursor and number take. */
  options: string[];
  /** A last faint line, which goes first when rows are short. */
  hint?: string;
  /** Set while a text box stands in for the answers: the lines over and under it, and the rows its text has. */
  typing?: { hint: string; lines: number; edits: boolean; note?: string };
}

/** How the words are drawn. */
export interface ApprovalFit {
  /** Whether the blank lines, and the faint hint, are drawn. */
  spaced: boolean;
  /** Rows of the preview shown at once: none under a command that is being edited, when there is no room for both. */
  shown: number;
  /** The preview doesn't fit, so a line under it says what part of it shows. */
  scrolls: boolean;
  /** The title (but a whole one, ApprovalWords.titleWhole), and each answer but the selected one, are cut to one line. */
  folded: boolean;
  /** The reasons, cut with an ellipsis if even so there is no room for them. */
  reasons: string[];
  /** Rows of text for the text box. */
  lines: number;
}

/** Fewer rows of a preview than this, its scroll line included, is hard to read: the blank lines go first. */
export const PREVIEW_LEAST = 4;
/** The rows a preview is never without: one of its own and its scroll line. */
const PREVIEW_MIN = 2;
/** The text box's rows round its text. */
const TEXT_BOX_EDGE = 2;
/** The rows of the note to the model that show while the preview needs the rest. */
const NOTE_LINES = 3;

/**
 * Fits the box into `maxRows` rows of `width` columns, with the answer `sel` selected. While all of it fits it is drawn
 * with its blank lines, as it always was. Otherwise the preview scrolls; then the blank lines go; then the title and
 * the answers take one line each, but for the selected one (moving the cursor shows each, see shownChoices), and the
 * reasons are cut last. Below about a dozen rows nothing more can give, and the box is as short as it gets.
 */
export function approvalFit(words: ApprovalWords, o: { width: number; maxRows: number; sel: number }): ApprovalFit {
  const width = Math.max(1, o.width - PANEL_EDGE);
  const rows = (texts: string[]) => textRows(texts, width);
  const { preview, reasons, typing } = words;
  const blanks = 4 + (reasons.length ? 1 : 0);
  const want = preview.length;
  if (typing) return typingFit(words, typing, { width, maxRows: o.maxRows, blanks });

  const question = words.question ? [words.question] : [];
  const whole = rows([words.title, ...reasons, ...question, ...words.options]);
  const hint = words.hint ? rows([words.hint]) : 0;
  const roomy = listFit({ rows: o.maxRows, around: whole + hint, blanks, want, least: PREVIEW_LEAST });
  const base = { reasons, lines: 0, folded: false };
  if (roomy.spaced) return { ...base, spaced: true, ...windowed(want, roomy.rows) };
  if (o.maxRows - whole >= Math.min(want, PREVIEW_LEAST))
    return { ...base, spaced: false, ...windowed(want, o.maxRows - whole) };

  const selected = rows([words.options[o.sel] ?? '']);
  const others = titleRows(words, width) + rows(question) + words.options.length - 1 + selected;
  const cut = cutReasons(reasons, width, o.maxRows - others - Math.min(want, PREVIEW_MIN));
  return {
    ...base,
    spaced: false,
    folded: true,
    reasons: cut,
    ...windowed(want, o.maxRows - others - rows(cut)),
  };
}

/**
 * The answers as the box lists them, each on one line of text. The selected one shows in full, but never at the cost of
 * the others: one too long for the rows that are left when all else is at its shortest is cut. A grant is cut in the
 * middle, as its end says how long it holds and the command it names is whole in the preview; any other at its end.
 */
export function shownChoices(
  choices: ApprovalChoice[],
  round: Pick<ApprovalWords, 'reasons' | 'question'>,
  o: { width: number; maxRows: number },
): ApprovalChoice[] {
  const width = Math.max(1, o.width - PANEL_EDGE);
  const others =
    1 + round.reasons.length + textRows(round.question ? [round.question] : [], width) + choices.length - 1;
  const room = Math.max(1, o.maxRows - others - PREVIEW_MIN);
  return choices.map((choice) => {
    const [before, named, after] = (choice.parts ?? ['', choice.label, '']).map(inOneLine);
    const fits = (name: string) => textRows([`❯ 1. ${before}${name}${after}`], width) <= room;
    const grant = choice.answer === 'always' || choice.answer === 'project';
    const name = shortened(named, { most: room * width, end: grant, fits });
    return {
      ...choice,
      label: `${before}${name}${after}`,
      ...(choice.parts && { parts: [before, name, after] as const }),
    };
  });
}

/** `s`, or if it doesn't fit as much of its start as does, and of its `end` when asked: `most` characters or fewer. */
function shortened(s: string, o: { most: number; end: boolean; fits: (s: string) => boolean }): string {
  if (o.fits(s)) return s;
  const parts = o.end ? 2 : 1;
  for (let each = Math.ceil(Math.min(s.length, o.most) / parts); each > 0; each -= Math.ceil(each * 0.1)) {
    const cut = `${headText(s, each)}…${o.end ? tailText(s, each) : ''}`;
    if (o.fits(cut)) return cut;
  }
  return '…';
}

/** Whether an answer is cut to one line in a `folded` box while it isn't selected, so its number can't answer yet. */
export const isAnswerCut = (option: string, width: number) => textRows([option], width - PANEL_EDGE) > 1;

/** The box while a text box is open in it. The command being edited is in that box, so its preview may go. */
function typingFit(
  words: ApprovalWords,
  typing: NonNullable<ApprovalWords['typing']>,
  o: { width: number; maxRows: number; blanks: number },
): ApprovalFit {
  const { title, preview, reasons } = words;
  const round = textRows([typing.hint, ...(typing.note ? [typing.note] : [])], o.width) + TEXT_BOX_EDGE;
  const whole = textRows([title, ...reasons], o.width) + round;
  const spare = o.maxRows - whole - o.blanks - preview.length - typing.lines;
  if (spare >= 0)
    return {
      spaced: true,
      folded: false,
      reasons,
      shown: preview.length,
      scrolls: false,
      lines: typing.lines + spare,
    };
  const others = titleRows(words, o.width) + round;
  const least = typing.edits ? 1 : 1 + PREVIEW_MIN;
  const cut = cutReasons(reasons, o.width, o.maxRows - others - least);
  const room = o.maxRows - others - textRows(cut, o.width);
  const base = { spaced: false, folded: true, reasons: cut };
  if (typing.edits) return { ...base, shown: 0, scrolls: false, lines: Math.max(1, room) };
  const lines = Math.max(1, Math.min(NOTE_LINES, room - PREVIEW_LEAST));
  return { ...base, ...windowed(preview.length, room - lines), lines };
}

/** The rows the title takes once the box is folded: one, cut, or all it needs when it is whole. */
const titleRows = ({ title, titleWhole }: ApprovalWords, width: number): number =>
  titleWhole ? textRows([title], width) : 1;

/** The preview's rows in `room`: all of them, or as many as leave a row for the line that says there are more. */
function windowed(want: number, room: number): { shown: number; scrolls: boolean } {
  if (want <= room) return { shown: want, scrolls: false };
  return { shown: Math.max(1, room - 1), scrolls: true };
}

/**
 * A reason in at most `max` rows. The sandbox's ends in what the answers answer ("Run it again without the
 * sandbox?"), so that stays whole and what comes before it is cut.
 */
function cutReason(reason: string, width: number, max: number): string[] {
  const asked = /\. ([^.]*\?)$/.exec(reason)?.[1];
  if (!asked || textRows([reason], width) <= max) return wrappedLines(reason, width, max);
  const end = wrappedLines(asked, width, max);
  const before = reason.slice(0, -asked.length).trim();
  return max > end.length ? [...wrappedLines(before, width, max - end.length), ...end] : end;
}

/** The reasons in at most `room` rows together, none below one. */
function cutReasons(reasons: string[], width: number, room: number): string[] {
  let left = room;
  return reasons.map((reason, i) => {
    const lines = cutReason(reason, width, left - (reasons.length - 1 - i));
    left -= lines.length;
    return lines.join('\n');
  });
}
