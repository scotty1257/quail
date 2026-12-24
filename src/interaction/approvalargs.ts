import type { ApprovalRequest } from '../agent/events';

/**
 * How many characters of values a request's arguments may carry before the long ones are cut. The text goes in one
 * frame, and JSON writes a character in up to six bytes, so even twice this stays far under MAX_FRAME_BYTES: a frame
 * over that is dropped, and the turn would wait for an answer nobody was asked for.
 */
export const MAX_ARGS_CHARS = 32_000;

/** The tools whose card shows something else in full: the command, or the plan. */
const SHOWN_ANOTHER_WAY: ReadonlySet<string> = new Set(['run_command', 'exit_plan']);

/** What sets a value's later lines in from the margin, where only an argument's name starts. */
const INDENT = '  ';

/** About how many characters a card or a terminal fits in a row; only the order of the arguments hangs on it. */
const ROW_CHARS = 80;

/** Blank lines or spaces in a row beyond these are counted, not drawn: enough of either pushes the rest out of view. */
const MAX_BLANK_LINES = 3;
const LONG_SPACES = /[^\S\n]{41,}/g;

/**
 * Characters that draw nothing, or move the text around them: controls (but not a tab or a line break), format
 * characters such as the bidirectional overrides and the zero-width ones, the other line separators, half a surrogate
 * pair, and the letters and symbols that are blank. The joiner in an emoji or a Persian word is one too: on the card a
 * call is allowed from, seeing it is worth more than the joined shape.
 */
const UNSEEN = /(?![\t\n])[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800]/gu;

/** A name written as it is. Any other is quoted, so a name can't hold a value of its own or start with an indent. */
const PLAIN_NAME = /^[\w$.-]+$/;

type Args = ApprovalRequest['args'];

/**
 * What a call would send, for a request with no preview to show instead (an MCP tool, a fetch): every argument on a
 * line of its own, `name: value`, as plain text. Its label names only the first, so without this the owner allows the
 * rest unseen. The text comes from the model, so nothing in it can pass for another argument or hide one: a value's
 * later lines are indented (a client that wraps lines has to indent the wrapped rows as well, see splitArgs), a
 * character that can't be seen is written as an escape, a run of blank lines is a count, and the arguments that take
 * the fewest rows come first. Undefined when the request shows what it does another way (a command, a diff, a plan, a
 * question) or has no arguments.
 */
export function approvalArgs(req: Pick<ApprovalRequest, 'tool' | 'args' | 'preview' | 'question'>): string | undefined {
  if (req.preview || req.question || SHOWN_ANOTHER_WAY.has(req.tool.name)) return undefined;
  const values = given(req.args).map(([name, value]) => ({ name: nameText(name), text: valueText(value) }));
  if (!values.length) return undefined;
  const size = values.reduce((sum, { name, text }) => sum + name.length + text.length, 0);
  // Too long, each value keeps an equal share, so a long one never hides the arguments after it.
  const share = size > MAX_ARGS_CHARS ? Math.floor(MAX_ARGS_CHARS / values.length) : size;
  const texts = values.map(({ name, text }) => `${name}: ${cut(text, share, '\n')}`);
  // The shares bound the values, not the names or how many there are.
  return cut(fewestRowsFirst(texts).map(indented).join('\n'), MAX_ARGS_CHARS * 2, '\n');
}

/**
 * The text of approvalArgs taken apart, an argument to a piece, its later lines without their indent: for a client to
 * draw each as a block of its own with every row after the first set in, the wrapped ones too.
 */
export const splitArgs = (args: string): string[] =>
  args.split(/\n(?! {2})/).map((arg) => arg.replaceAll(`\n${INDENT}`, '\n'));

/**
 * The arguments as one line of JSON for the terminal's box, in at most `max` characters: the short ones first, what
 * can't be seen as an escape, and how much is left out when they are cut.
 */
export function argsJson(args: Args, max: number): string {
  const parts = given(args).map(([name, value]) => legible(`${JSON.stringify(name)}:${JSON.stringify(value)}`));
  return cut(`{${fewestRowsFirst(parts).join(',')}}`, max, '');
}

/** The arguments the call has a value for. */
const given = (args: Args): [string, unknown][] => Object.entries(args).filter(([, value]) => value !== undefined);

const nameText = (name: string): string => (PLAIN_NAME.test(name) ? name : legible(JSON.stringify(name)));

/** A value as text: a string as it is (a blank one in quotes, so it is seen to be blank), anything else as JSON. */
const valueText = (value: unknown): string =>
  legible(typeof value === 'string' && value.trim() ? value : JSON.stringify(value));

/** The text with nothing in it that can't be seen: escapes for such characters, and long blank stretches counted. */
function legible(text: string): string {
  const seen = text.replaceAll('\r\n', '\n').replace(UNSEEN, escaped);
  return countBlankLines(seen).replace(LONG_SPACES, (run) => ` (${count(run.length)} spaces) `);
}

/** A character as JSON and JavaScript write it: `\u202e`, or `\u{e0041}` outside the basic plane. */
function escaped(char: string): string {
  const code = (char.codePointAt(0) ?? 0).toString(16);
  return code.length > 4 ? `\\u{${code}}` : `\\u${code.padStart(4, '0')}`;
}

/** The text with every run of more than MAX_BLANK_LINES blank lines as one line that says how many there were. */
function countBlankLines(text: string): string {
  const lines: string[] = [];
  let blank: string[] = [];
  const endRun = () => {
    for (const line of blank.length > MAX_BLANK_LINES ? [`(${count(blank.length)} blank lines)`] : blank)
      lines.push(line);
    blank = [];
  };
  for (const line of text.split('\n')) {
    if (!line.trim()) {
      blank.push(line);
      continue;
    }
    endRun();
    lines.push(line);
  }
  endRun();
  return lines.join('\n');
}

/**
 * The texts by the rows each takes, so a long one is never above a short one, and those that take as many by their
 * length: where the end is cut off, what is lost is the longest.
 */
function fewestRowsFirst(texts: string[]): string[] {
  const rows = (text: string) =>
    text.split('\n').reduce((sum, line) => sum + Math.max(1, Math.ceil(line.length / ROW_CHARS)), 0);
  return texts
    .map((text) => ({ text, rows: rows(text) }))
    .sort((a, b) => a.rows - b.rows || a.text.length - b.text.length)
    .map(({ text }) => text);
}

/** The text with every line after its first set in from the margin. */
const indented = (text: string): string => text.replaceAll('\n', `\n${INDENT}`);

/** At most `max` characters of the text and, when that is not all of it, `gap` and how many were left out. */
function cut(text: string, max: number, gap: string): string {
  if (text.length <= max) return text;
  // Not between the halves of a character outside the basic plane, such as an emoji.
  const kept = text.slice(0, max).replace(/[\uD800-\uDBFF]$/, '');
  return `${kept}${gap}… ${count(text.length - kept.length)} more characters not shown`;
}

const count = (n: number): string => n.toLocaleString('en-US');
