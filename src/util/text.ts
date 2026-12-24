/**
 * Text that enters the conversation history. It is normalized once, on the way in, so equal tool results are equal
 * bytes: the model server reuses its cache only for a byte-identical prefix (see src/agent/request.ts).
 */

/**
 * Line endings and control characters a tool can emit that would otherwise make equal results differ. A title or link
 * (`ESC ] … BEL`) ends with its line: in a file, one without its end would take out every line up to the next BEL, and
 * the model would not know that they are there.
 */
// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b\n]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;

/**
 * Normalize text before it enters history: LF line endings, no terminal escapes or stray control characters, and no
 * half of a surrogate pair (see wellFormed), whichever tool cut its output there.
 */
export function normalizeText(s: string): string {
  return wellFormed(s.replace(/\r\n?/g, '\n').replace(ANSI, '').replace(CONTROL, ''));
}

/** Half of a surrogate pair on its own: a high one with no low one after it, or a low one with no high one before. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/**
 * `s` with each half of a broken surrogate pair replaced by U+FFFD (what String.prototype.toWellFormed does, which
 * the ES2023 target doesn't have). Half a pair is not a character: it shows as a box, and in a request body it is an
 * escape a strict JSON parser refuses.
 */
export function wellFormed(s: string): string {
  return s.replace(LONE_SURROGATE, '\uFFFD');
}

/** Whether `s` shows nothing: it has only spaces, control characters and ones without a shape (a zero-width space). */
export const isBlank = (s: string): boolean => /^[\s\p{Cc}\p{Default_Ignorable_Code_Point}]*$/u.test(s);

/**
 * A command's output as the model is shown it: without the blank space it ends with, and '' when that is all there is.
 * What it starts with stays: the first line of a printed part of a file can be blank or indented.
 */
export const shownOutput = (out: string): string => (out.trim() ? out.trimEnd() : '');

/** A file or plugin name in the characters a command's or agent's name keeps: lowercase letters, digits, `-`, `_`. */
export const nameSlug = (text: string) => text.toLowerCase().replace(/[^a-z0-9-_]/g, '-');

/** Whether cutting `s` before index `at` would separate the two halves of a surrogate pair (an emoji, say). */
export function splitsPair(s: string, at: number): boolean {
  if (at <= 0 || at >= s.length) return false;
  const [before, after] = [s.charCodeAt(at - 1), s.charCodeAt(at)];
  return before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff;
}

/** At most the first `max` UTF-16 units of `s`, one fewer when the cut would fall inside a character. */
export function headText(s: string, max: number): string {
  if (s.length <= max) return s;
  return s.slice(0, splitsPair(s, max) ? max - 1 : max);
}

/** At most the last `max` UTF-16 units of `s`, one fewer when the cut would fall inside a character. */
export function tailText(s: string, max: number): string {
  if (s.length <= max) return s;
  const at = s.length - max;
  return s.slice(splitsPair(s, at) ? at + 1 : at);
}

// eslint-disable-next-line no-control-regex
const C1_CSI = /\x9b[0-?]*[ -/]*[@-~]/g;
// eslint-disable-next-line no-control-regex
const ANY_CONTROL = /[\x00-\x1f\x7f-\x9f]/g;
/**
 * The bidirectional marks, embeddings, overrides and isolates: they reorder what follows (`evil` U+202E `txt.sh`
 * shows as `evilhs.txt`). Written as escapes, since the characters themselves are invisible in source (Trojan Source).
 */
const BIDI_CONTROL = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;

/** `s` without the marks that turn the reading direction round, so an address or a name reads in the order written. */
export function withoutReversal(s: string): string {
  return s.replace(BIDI_CONTROL, '');
}

/**
 * What can't be seen but changes what a text says or how it reads: every control character but a tab and a line
 * break, the other line separators, the bidirectional controls, and the zero-width characters that join nothing. The
 * joiners in an emoji or a Persian word are left out: there they are part of the word.
 */
const HIDDEN = /(?![\t\n])[\p{Cc}\u2028\u2029\u00AD\u200B\u2060\uFEFF\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/gu;

/**
 * `s` with each character that can't be seen written as an escape (`\u202e`), for what the owner is asked to allow: a
 * command, a change. Taking such characters out, as displaySafe does, would show less than what is about to run.
 */
export function writtenOut(s: string): string {
  return s.replaceAll('\r\n', '\n').replace(HIDDEN, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

/**
 * One line of untrusted text made safe to print: terminal escapes (including the 8-bit CSI), C0 and C1 controls and
 * bidirectional controls removed, and tabs and line breaks turned into spaces. For strings from the network, such as
 * a model card, or a file name, that could otherwise move the cursor, retitle the terminal, plant a hyperlink or read
 * as another name.
 */
export function displayText(s: string): string {
  return withoutReversal(
    s
      .replace(/[\t\n\r]/g, ' ') // first, so that a title over several lines goes whole
      .replace(ANSI, '')
      .replace(C1_CSI, '')
      .replace(ANY_CONTROL, ''),
  );
}

/**
 * Every control character, line breaks and the 8-bit ones (U+0085, U+009B) among them, the line and paragraph
 * separators, and every character that nobody sees or that turns the reading direction round. Variation selectors are
 * among them: a run of those after one letter can carry a whole sentence. JSON.stringify leaves most as they are.
 */
const UNSEEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu;

/** One line of untrusted text for the model, with a space for each character a reader would not see in it. */
export const withoutUnseen = (line: string): string => line.replace(UNSEEN, ' ');

/** Untrusted text for the model as one line: withoutUnseen, with runs of white space made one space. */
export const plainLine = (text: string): string => withoutUnseen(text).replace(/\s+/g, ' ').trim();

/**
 * An OSC or device string runs to its terminator (BEL, ST) or, as VT500-style parsers such as alacritty's end it, to
 * the next ESC or the end of the text: so the terminator is optional, and an OSC cut short by another escape
 * (`ESC ] 52;c;… ESC [ 0 m`) still goes. The escape that ended it is left for the next pattern.
 */
// eslint-disable-next-line no-control-regex
const OSC = /(?:\x1b\]|\x9d)[^\x07\x9c\x1b]*(?:\x07|\x9c|\x1b\\)?/g;
// eslint-disable-next-line no-control-regex
const DEVICE_STRING = /(?:\x1b[PX^_]|[\x90\x98\x9e\x9f])[^\x9c\x1b]*(?:\x9c|\x1b\\)?/g;
/** The other sequences whole (CSI, 7-bit and 8-bit, and a character set's), then any control character left over. */
// eslint-disable-next-line no-control-regex
const SEQUENCE_OR_CONTROL = /(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]|\x1b[ -/]+[0-~]|[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;
/** A colour or a text style (SGR), the only sequence kept. */
// eslint-disable-next-line no-control-regex
const COLOUR = /^\x1b\[[0-9;:]*m$/;

/**
 * Untrusted text (tool output, model text, file names) made safe to print, keeping its layout and colours: a terminal
 * finds nothing in it to act on but line breaks, tabs and SGR colour. Ink drops much of this itself, but it lets a
 * hyperlink (OSC 8) through, and not all text goes through Ink (`quail -p`, `quail memory`). quail adds its own
 * links after this, so they survive.
 *
 * It must be the last thing done to a text before it is styled: a decoder run later can put a control character back.
 * An escape never stays unless its whole colour sequence is there, so neither a text that comes in pieces nor two
 * texts printed side by side can make a sequence together.
 */
export function displaySafe(s: string): string {
  if (!/[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(s)) return s;
  return s
    .replace(OSC, '')
    .replace(DEVICE_STRING, '')
    .replace(SEQUENCE_OR_CONTROL, (found) => (COLOUR.test(found) ? found : ''));
}

/**
 * Text typed or pasted into a prompt, with LF line endings and tabs kept and every other control character and escape
 * sequence gone: a log copied from a terminal holds them, and the model would read them as part of the message.
 */
export const promptText = (s: string): string => normalizeText(displaySafe(s));
