/**
 * Text that a document writes above or below the line. Taken as it comes, 10⁶ would read 106 and nothing would show it,
 * so it is marked: `10^6`, `x^(n+1)`, `log_2 8`. What can be read in one way only stays as it is: `H2O`, `2nd`.
 */

/** Above the line or below it. */
export type Raise = '^' | '_';

/** The raise that Word's and Excel's `vertAlign` names. */
export function raiseOf(align: string | undefined): Raise | undefined {
  if (align === 'superscript') return '^';
  return align === 'subscript' ? '_' : undefined;
}

/** A number or a word, with a sign or without: it needs no brackets to be read as one. */
const SIMPLE = /^[-+−–]?[\p{L}\p{N}.,]+$/u;
const STARTS_AS_WORD = /^[\p{L}\p{N}]/u;
const HAS_WORD = /[\p{L}\p{N}]/u;
const LETTER_AT_END = /\p{L}$/u;
const DIGIT_AT_END = /\d$/;
const NUMBER = /^\d+(?:\.\d+)?$/;
/** What `1st`, `1er` and `2e` end in, but no other single letter: 2ⁿ is a number of its own, and not 2n. */
const ORDINAL_END = /^(?:\p{L}{2,}|[aeo])$/iu;

/** Whether `text`, raised by `mark`, can't be misread without the mark, between what is `before` it and `after` it. */
function isPlainWithout(mark: Raise, text: string, before: string, after: string): boolean {
  if (!HAS_WORD.test(text)) return true;
  if (mark === '^') return DIGIT_AT_END.test(before) && ORDINAL_END.test(text);
  return LETTER_AT_END.test(before) && NUMBER.test(text) && !/^\d/.test(after);
}

/** `text` with the mark that says where it stands; nothing for no text. */
export function raised(mark: Raise, text: string): string {
  if (!text) return '';
  return SIMPLE.test(text) ? mark + text : `${mark}(${text})`;
}

/** Enough of the end of a text to tell whether it is raised. */
const TAIL_CHARS = 100;

/** Whether `text` ends in something raised that a letter or digit right after it would seem to be a part of. */
const endsRaised = (text: string): boolean => /[\^_][-+−–]?[\p{L}\p{N}.,]+$/u.test(text.slice(-TAIL_CHARS));

/**
 * The parts of an equation, one after the other, apart where one would otherwise go on with a power of the last:
 * `x^2 3`. It keeps the end of what it has beside the whole: looking at the end of a string that grows copies all of it.
 */
export class JoinedText {
  text = '';
  private tail = '';

  add(text: string): void {
    const gap = STARTS_AS_WORD.test(text) && endsRaised(this.tail) ? ' ' : '';
    this.text += gap + text;
    this.tail = (this.tail + gap + text.slice(-TAIL_CHARS)).slice(-TAIL_CHARS);
  }
}

/** A line of text put together from the runs that a document splits it into. */
export class RaisedText {
  private text = '';
  /** The raised text that is still being written: it can go on in the next run. */
  private open: { mark: Raise; text: string } | undefined;
  private isAfterRaised = false;
  /** The last character written, if it is on the line. The end of `text` would do, but looking at it copies it all. */
  private last = '';

  write(text: string, raise?: Raise): void {
    if (!text) return;
    if (raise !== this.open?.mark) this.closeRaised(raise ?? text);
    if (raise) {
      this.open ??= { mark: raise, text: '' };
      this.open.text += text;
      return;
    }
    this.text += this.isAfterRaised && STARTS_AS_WORD.test(text) ? ` ${text}` : text;
    this.isAfterRaised = false;
    this.last = text.slice(-1);
  }

  /** Writes an equation, whose powers are marked already. */
  writeEquation(text: string): void {
    this.write(text);
    this.isAfterRaised = endsRaised(text);
  }

  /** Writes what was raised, now that it is known what comes after it. */
  private closeRaised(next: string): void {
    const { open } = this;
    this.open = undefined;
    if (!open) return;
    const text = open.text.trim();
    const before = open.text.slice(0, open.text.length - open.text.trimStart().length);
    const after = open.text.slice(open.text.trimEnd().length);
    const isPlain = isPlainWithout(open.mark, text, before || this.last, after || next);
    this.text += isPlain ? open.text : before + raised(open.mark, text) + after;
    this.isAfterRaised = !isPlain && !after && SIMPLE.test(text);
    this.last = '';
  }

  /** All that was written. */
  whole(): string {
    this.closeRaised('');
    return this.text;
  }
}
