/** A control character, a line break included: none may sit in a label. */
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
/**
 * The marks that turn the reading direction round (the Arabic letter mark, the left-to-right and right-to-left
 * marks, the embeddings and overrides, the isolates). A name holding one can display as other than it is written,
 * "gnp.exe" after an override reading "exe.png", on the map, in the legend and in the terminal's line. Text that is
 * itself written right to left needs none of them.
 */
const BIDI = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/;
/**
 * Half of a surrogate pair on its own: no character at all, and JSON writes each as six bytes, enough of them to push
 * the largest card past a frame.
 */
const LONE_SURROGATE = /\p{Surrogate}/gu;

/**
 * Whether text is one line of plain text of at most `max` UTF-16 units: no control character, line break or mark
 * that turns the reading direction round. A map label and a source's title are both held to it.
 */
export const isPlainLine = (v: unknown, max: number): v is string =>
  typeof v === 'string' && v.length <= max && !CONTROL.test(v) && !BIDI.test(v);

/**
 * A name as a label: control characters and line breaks become spaces, the marks that turn the reading direction
 * round are taken out, a lone surrogate becomes the replacement mark, runs of space collapse, and anything past
 * `max` is cut with an ellipsis. Cut by code point, so an emoji is never left as half a surrogate pair.
 */
export function plainLabel(text: string, max: number): string {
  const flat = text
    .replace(new RegExp(BIDI.source, 'g'), '')
    .replace(new RegExp(CONTROL.source, 'g'), ' ')
    .replace(LONE_SURROGATE, '\ufffd')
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
