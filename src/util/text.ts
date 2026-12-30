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
 * The characters that draw nothing or move the text around them: controls (but not a tab or a line break), format
 * characters such as the bidirectional overrides, the zero-width ones and the tags, the other line separators, half a
 * surrogate pair, and the letters, selectors and symbols that are blank.
 */
const HIDDEN = String.raw`(?![\t\n])[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800]`;
/** What looks like a space or like nothing at all and yet splits no command: a shell reads `a<U+00A0>b` as one word. */
const NO_PLAIN_SPACE = String.raw`(?! )\p{Zs}|\uFFFC`;
const VIRAMA = String.raw`[\u094D\u09CD\u0A4D\u0ACD\u0B4D\u0BCD\u0C4D\u0CCD\u0D4D\u0DCA]`;
/**
 * Where such a character is part of a word: the joiner between two emoji and the selector that gives one its colours,
 * a keycap's selector, the joiners between two Arabic-script letters (Persian has them in ordinary words) and after a
 * virama, the sign that joins two letters in Sinhala, Malayalam and the other scripts of India, or between a letter and
 * its virama (Bengali has that in ordinary words). The flags of England,
 * Scotland and Wales are a black flag and their names in tags: those three alone, as tags can carry any sentence.
 */
const PART_OF_A_WORD = [
  String.raw`(?<=\p{Extended_Pictographic}[\uFE0F\u{1F3FB}-\u{1F3FF}]?)\u200D(?=\p{Extended_Pictographic})`,
  String.raw`(?<=\p{Extended_Pictographic})\uFE0F`,
  String.raw`(?<=[0-9#*])\uFE0F(?=\u20E3)`,
  String.raw`(?<=(?=\p{L})\p{Script=Arabic}\p{M}*)[\u200C\u200D](?=(?=\p{L})\p{Script=Arabic})`,
  String.raw`(?<=${VIRAMA})[\u200C\u200D]`,
  String.raw`(?<=\p{L})\u200D(?=${VIRAMA})`,
  ...['gbeng', 'gbsct', 'gbwls'].map((place) => `\u{1F3F4}${inTags(place)}\u{E007F}`),
].join('|');
const EVERY_HIDDEN = new RegExp(`${HIDDEN}|${NO_PLAIN_SPACE}`, 'gu');
const HIDDEN_IN_PROSE = new RegExp(`(${PART_OF_A_WORD})|${HIDDEN}`, 'gu');

/** A word in tag characters, which draw nothing. */
function inTags(word: string): string {
  return word.replace(/./g, (letter) => String.fromCodePoint(0xe0000 + letter.charCodeAt(0)));
}

/** A character as JavaScript writes it: `\u202e`, or `\u{e0041}` outside the basic plane, where four digits end early. */
function escaped(char: string): string {
  const code = (char.codePointAt(0) ?? 0).toString(16);
  return code.length > 4 ? `\\u{${code}}` : `\\u${code.padStart(4, '0')}`;
}

/**
 * `s` with each character that can't be seen written as an escape (`\u202e`), for what the owner is asked to allow: a
 * command, a path, an argument. Taking such characters out, as displaySafe does, would show less than what is about to
 * run, and leaving them in an emoji would leave them where nobody looks. A carriage return and a space that is not the
 * plain one are among them, since a shell passes both on. `prose` is for text that is only read or written, the
 * content of a changed file or a plan: there a joiner that is part of an emoji or a word stays, and so do such spaces
 * and the carriage return of a line's end.
 */
export function writtenOut(s: string, { prose = false }: { prose?: boolean } = {}): string {
  if (!prose) return s.replace(EVERY_HIDDEN, escaped);
  return s
    .replaceAll('\r\n', '\n')
    .replace(HIDDEN_IN_PROSE, (found, partOfAWord: string | undefined) => partOfAWord ?? escaped(found));
}

/** Whether a text that is only read or written has a character in it that nobody can see (writtenOut's `prose`). */
export const holdsUnseen = (s: string): boolean => writtenOut(s, { prose: true }) !== s.replaceAll('\r\n', '\n');

/**
 * writtenOut on one line, a line break and a tab as `\n` and `\t`: for a name, a reason or an answer that stands among
 * quail's own words, where a line of its own would read as one of quail's.
 */
export const inOneLine = (s: string): string => breaksWrittenOut(writtenOut(s));

/**
 * inOneLine for a name that is only read: of a picture, a folder, a branch, a file in a notice. An emoji, a Persian word
 * and the narrow space macOS puts in a screenshot's name stay as they are, as in prose. What the owner is asked to
 * allow, or what ran, takes inOneLine.
 */
export const nameInOneLine = (name: string): string =>
  breaksWrittenOut(writtenOut(name.replaceAll('\r', escaped), { prose: true }));

const breaksWrittenOut = (s: string): string => s.replaceAll('\n', '\\n').replaceAll('\t', '\\t');

/** `s` with each control character but a tab and a line break written as an escape, for a box the text is typed in. */
export function controlsWrittenOut(s: string): string {
  return s.replace(/(?![\t\n])\p{Cc}/gu, escaped);
}

/** The characters of `s` that can't be seen, each once, as writtenOut writes them. */
export function unseenIn(s: string): string[] {
  return [...new Set(s.match(EVERY_HIDDEN)?.map(escaped))];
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
 * The last line that isn't empty in a command's output so far: what is shown of it while it runs. Taking only the colours
 * out would not do, as what stands on both sides of one can be a sequence together.
 */
export function lastLine(output: string): string | undefined {
  return output
    .split(/[\r\n]+/)
    .map((line) => displayText(line).trim())
    .filter(Boolean)
    .at(-1);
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
/** The two marks that force an order on what follows, whatever its letters. No language needs them in prose. */
const FORCED_ORDER = /[\u202D\u202E]/g;
/** The other sequences whole (CSI, 7-bit and 8-bit, and a character set's), then any control character left over. */
// eslint-disable-next-line no-control-regex
const SEQUENCE_OR_CONTROL = /(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]|\x1b[ -/]+[0-~]|[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;
/** A colour or a text style (SGR), the only sequence kept: its numbers. */
// eslint-disable-next-line no-control-regex
const COLOUR = /^\x1b\[([0-9;:]*)m$/;
/** How many numbers a colour takes when it is given by its place in the palette (`38;5;8`) or by its parts. */
const COLOUR_NUMBERS: Record<string, number> = { '5': 3, '2': 5 };

/**
 * A sequence as it is printed: a colour or a style, without conceal (8), which is no colour but hides the words after
 * it; nothing for any other sequence. An 8 inside a colour given by number is that colour's own.
 */
function colourOnly(sequence: string): string {
  const numbers = COLOUR.exec(sequence)?.[1];
  if (numbers === undefined) return '';
  const rest = numbers.split(';');
  const kept: string[] = [];
  while (rest.length) {
    const given = /^[345]8$/.test(rest[0]) ? COLOUR_NUMBERS[rest[1]] : undefined;
    const setting = rest.splice(0, given ?? 1);
    if (Number.parseInt(setting[0], 10) !== 8) kept.push(...setting);
  }
  return kept.length ? `\x1b[${kept.join(';')}m` : '';
}

/** What no shown text has a use for: a control character, but for a tab and a line break, and a forced order. */
// eslint-disable-next-line no-control-regex
const UNFIT = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u202D\u202E]/;
const EVERY_UNFIT = new RegExp(UNFIT, 'g');

/** Markdown's line breaks, each as one character: it reads a carriage return as one, alone or before a line feed. */
export const plainBreaks = (markdown: string): string => markdown.replace(/\r\n?/g, '\n');

/**
 * The words of an answer fit for a web page: what displaySafe takes out for a terminal, without its colours. Markdown
 * turns `&#8238;` into the character it names, so this comes after the parser as well as before it.
 */
export function answerText(s: string): string {
  return s.replace(EVERY_UNFIT, '');
}

/**
 * Untrusted text (tool output, model text, file names) made safe to print, keeping its layout and colours: a terminal
 * finds nothing in it to act on but line breaks, tabs and SGR colour, and shows its words in the order they are written
 * (the marks Arabic and Hebrew use are left). Ink drops much of this itself, but it lets a
 * hyperlink (OSC 8) through, and not all text goes through Ink (`quail -p`, `quail memory`). quail adds its own
 * links after this, so they survive.
 *
 * It must be the last thing done to a text before it is styled: a decoder run later can put a control character back.
 * An escape never stays unless its whole colour sequence is there, so neither a text that comes in pieces nor two
 * texts printed side by side can make a sequence together.
 */
export function displaySafe(s: string): string {
  if (!UNFIT.test(s)) return s;
  return s
    .replace(FORCED_ORDER, '')
    .replace(OSC, '')
    .replace(DEVICE_STRING, '')
    .replace(SEQUENCE_OR_CONTROL, colourOnly);
}

/**
 * displaySafe for a text that is printed by itself, with no Ink around it: a colour or a style it leaves on ends with
 * it, before its last line breaks, so it can't run on into what is printed next.
 */
export function displayAlone(s: string): string {
  const safe = displaySafe(s);
  return safe.includes('\x1b') ? safe.replace(/\n*$/, (breaks) => `\x1b[0m${breaks}`) : safe;
}

/**
 * Text typed or pasted into a prompt, with LF line endings and tabs kept and every other control character and escape
 * sequence gone: a log copied from a terminal holds them, and the model would read them as part of the message. A
 * terminal pastes a line break as a carriage return, so those are read first: displaySafe drops them.
 */
export const promptText = (s: string): string => normalizeText(displaySafe(plainBreaks(s)));
