import type { ApprovalRequest } from '../agent/events';

/**
 * How many characters of values a request's arguments may carry before the long ones are cut. The text goes in one
 * frame, and JSON writes a character in up to six bytes, so even twice this stays far under MAX_FRAME_BYTES: a frame
 * over that is dropped, and the turn would wait for an answer nobody was asked for.
 */
export const MAX_ARGS_CHARS = 32_000;

/** The tools whose card shows something else in full: the command, or the plan. */
const SHOWN_ANOTHER_WAY: ReadonlySet<string> = new Set(['run_command', 'exit_plan']);

/** Everything a browser or a terminal may break a line at. */
const LINE_BREAK = /\r\n|[\n\r\v\f\u0085\u2028\u2029]/;

/**
 * What a call would send, for a request with no preview to show instead (an MCP tool, a fetch): every argument on a
 * line of its own, `name: value`, as plain text. Its label names only the first, so without this the owner allows the
 * rest unseen. The later lines of a value are indented, so a value can never pass for another argument. Undefined when
 * the request shows what it does another way (a command, a diff, a plan, a question) or has no arguments.
 */
export function approvalArgs(req: Pick<ApprovalRequest, 'tool' | 'args' | 'preview' | 'question'>): string | undefined {
  if (req.preview || req.question || SHOWN_ANOTHER_WAY.has(req.tool.name)) return undefined;
  const given = Object.entries(req.args).filter(([, value]) => value !== undefined);
  if (!given.length) return undefined;
  const values = given.map(([name, value]) => ({ name, text: valueText(value) }));
  const size = values.reduce((sum, { name, text }) => sum + name.length + text.length, 0);
  // Too long, each value keeps an equal share, so a long one never hides the arguments after it.
  const share = size > MAX_ARGS_CHARS ? Math.floor(MAX_ARGS_CHARS / values.length) : size;
  const lines = values.map(({ name, text }) => indented(`${name}: ${cut(text, share)}`));
  // The shares bound the values, not the names or how many there are.
  return cut(lines.join('\n'), MAX_ARGS_CHARS * 2);
}

/** A value as text: a string as it is (an empty one as `""`, so it is seen to be empty), anything else as JSON. */
const valueText = (value: unknown): string => (typeof value === 'string' && value ? value : JSON.stringify(value));

/** The text with every line after its first set in from the margin. */
const indented = (text: string): string => text.split(LINE_BREAK).join('\n  ');

/** At most `max` characters of the text and, when that is not all of it, a line saying how many were left out. */
function cut(text: string, max: number): string {
  if (text.length <= max) return text;
  // Not between the halves of a character outside the basic plane, such as an emoji.
  const kept = text.slice(0, max).replace(/[\uD800-\uDBFF]$/, '');
  return `${kept}\n… ${(text.length - kept.length).toLocaleString('en-US')} more characters not shown`;
}
