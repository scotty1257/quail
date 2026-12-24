import { wellFormed, withoutReversal } from '../util/text';

/** A control character, a line break included: none may sit in a label. */
const CONTROL = /[\p{Cc}\p{Zl}\p{Zp}]/u;

/**
 * Whether text is one line of plain text of at most `max` UTF-16 units: no control character, line break or mark
 * that turns the reading direction round. A map label and a source's title are both held to it. A name holding such a
 * mark can display as other than it is written, "gnp.exe" after an override reading "exe.png", and text that is itself
 * written right to left needs none of them.
 */
export const isPlainLine = (v: unknown, max: number): v is string =>
  typeof v === 'string' && v.length <= max && !CONTROL.test(v) && withoutReversal(v) === v;

/**
 * A name as a label: control characters and line breaks become spaces, the marks that turn the reading direction
 * round are taken out, a lone surrogate becomes the replacement mark, runs of space collapse, and anything past
 * `max` is cut with an ellipsis. Cut by code point, so an emoji is never left as half a surrogate pair.
 */
export function plainLabel(text: string, max: number): string {
  const flat = wellFormed(withoutReversal(text).replace(new RegExp(CONTROL, 'gu'), ' '))
    .replace(/\s+/g, ' ')
    .trim();
  if (flat.length <= max) return flat;
  let cut = '';
  for (const char of flat) {
    if (cut.length + char.length > max - 1) break;
    cut += char;
  }
  return `${cut.trimEnd()}…`;
}
