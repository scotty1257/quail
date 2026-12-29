import { type DateFormat, dateText } from './exceldate';

/**
 * What a cell's number format makes of its number, as far as it changes what the number says: 0.255 is shown as
 * 25.5%, 1234.5 as $1234.5 and 45000 as a day. How many digits are shown changes nothing, so it isn't followed.
 */

/** What one section of a format code makes of a number. A code has up to three, for numbers above, below and at 0. */
interface Section {
  /** The numbers it is for (`[<100]`), when the code says so itself. */
  isFor?: (n: number) => boolean;
  date?: DateFormat;
  /** How many percent signs it has: each stands for a hundred times the number. */
  percents: number;
  /** The currency before the number, and after it. */
  before: string;
  after: string;
  /** Whether it shows the number at all, and not only a text such as `"-"`. */
  hasDigits: boolean;
}

export type NumberFormat = readonly Section[];

/** The longest format code Excel allows. A longer one isn't Excel's, and isn't read. */
const MAX_CODE_CHARS = 255;

const NOTHING: Readonly<Section> = { percents: 0, before: '', after: '', hasDigits: false };

/**
 * The formats every workbook has without writing them down, by their number. 27 to 36 and 50 to 58 are from the East
 * Asian versions of Excel. Some of those are times in one language and dates in another; dateText tells them apart.
 */
function builtinFormat(id: number): NumberFormat | undefined {
  const date = (format: DateFormat): NumberFormat => [{ ...NOTHING, date: format }];
  if ((id >= 14 && id <= 17) || (id >= 27 && id <= 36) || (id >= 50 && id <= 58)) return date('date');
  if ((id >= 18 && id <= 21) || id === 45 || id === 47) return date('time');
  if (id === 22) return date('datetime');
  if (id === 46) return date('elapsed');
  return id === 9 || id === 10 ? [{ ...NOTHING, percents: 1, hasDigits: true }] : undefined;
}

/** Currencies that formats name in letters: the codes of all of them, and what some are written as at home. */
const CURRENCY_NAMES = new Set([
  ...Intl.supportedValuesOf('currency'),
  ...['kr', 'kr.', 'zł', 'Kč', 'Ft', 'lei', 'Fr', 'Fr.', 'SFr.', 'лв', 'лв.', 'руб.', 'TL', 'Rp', 'S/', 'S/.', 'din.'],
]);

/** The currency in a text that a format puts beside the number; '' when it is something else. */
function currencyIn(text: string): string {
  const name = text.replace(/^[-+(\s]+/, '').trimEnd();
  return /\p{Sc}/u.test(name) || CURRENCY_NAMES.has(name) ? name : '';
}

const COMPARISONS: Readonly<Record<string, (n: number, to: number) => boolean>> = {
  '<': (n, to) => n < to,
  '<=': (n, to) => n <= to,
  '>': (n, to) => n > to,
  '>=': (n, to) => n >= to,
  '=': (n, to) => n === to,
  '<>': (n, to) => n !== to,
};

/**
 * Reads one format code from start to end. What quail doesn't know in it is taken for text that is shown as it is: a
 * program other than Excel may write `yyyy-mm-ddThh:mm` or `0.00 USD`, and the rest still says what the number is.
 */
class CodeReader {
  readonly sections: Section[] = [];
  private section: Section = { ...NOTHING };
  /** The letters of dates and times in the section, and the text that is shown as it is since the last other sign. */
  private letters = '';
  private shown = '';
  private isElapsed = false;

  constructor(code: string) {
    for (let at = 0; at < code.length; ) at += this.read(code, at);
    this.endSection();
  }

  /** Reads what starts at `at`, and returns its length. */
  private read(code: string, at: number): number {
    const sign = code[at];
    if (sign === '"') return this.readQuoted(code, at);
    if (sign === '\\') return this.show(code.slice(at + 1, at + 2), 2);
    if (/\p{Sc}/u.test(sign)) return this.show(sign, 1);
    if (/[a-z]/i.test(sign)) return this.readWord(code.slice(at));
    this.endShown();
    if (sign === '[') return this.readBrackets(code, at);
    // The width of a character, and one that fills the cell: both only move the number.
    if (sign === '_' || sign === '*') return 2;
    if (sign === ';') this.endSection();
    if (sign === '%') this.section.percents++;
    // After the letters of a date they are a part of it, such as the thousandths of ss.000.
    if (/[0#?]/.test(sign) && !this.letters && !this.isElapsed) this.section.hasDigits = true;
    return 1;
  }

  private show(text: string, length: number): number {
    this.shown += text;
    return length;
  }

  private readQuoted(code: string, at: number): number {
    const end = code.indexOf('"', at + 1);
    return end < 0 ? code.length - at : this.show(code.slice(at + 1, end), end + 1 - at);
  }

  private readBrackets(code: string, at: number): number {
    const end = code.indexOf(']', at);
    if (end < 0) return 1;
    const inside = code.slice(at + 1, end);
    const currency = /^\$([^-]*)/.exec(inside);
    const condition = /^(<=|>=|<>|<|>|=)(-?[\d.]+(?:e[+-]?\d+)?)$/i.exec(inside);
    if (currency) this.addCurrency(currency[1].trim());
    else if (condition) this.section.isFor = (n) => COMPARISONS[condition[1]](n, Number(condition[2]));
    else if (/^(?:h+|m+|s+)$/i.test(inside)) this.isElapsed = true;
    return end + 1 - at;
  }

  /** Reads the word that `rest` starts with: `General`, the E of 1E+3, the parts of a date, a currency or a text. */
  private readWord(rest: string): number {
    const [number] = /^(?:general|e[+-])/i.exec(rest) ?? [];
    if (number) {
      this.endShown();
      this.section.hasDigits = true;
      return number.length;
    }
    const [noon] = /^(?:am\/pm|a\/p)/i.exec(rest) ?? [];
    if (noon) return noon.length;
    const [word] = /^[a-z]+?(?=am\/pm|a\/p|[^a-z]|$)/i.exec(rest) ?? [rest];
    // g and e are the years of an emperor, and b those of the Buddhist calendar. In a word with any other letter only
    // the ones that are there twice stand for a part of a date: the days and hours of ddThh, but no d of "Standard".
    const isDate = /^[ymdhsgeb]+$/i.test(word) && !CURRENCY_NAMES.has(word);
    const parts = isDate ? word : (word.match(/([ymdhs])\1+/gi) ?? []).join('');
    this.letters += parts.toLowerCase();
    if (isDate) this.endShown();
    else this.show(word, 0);
    return word.length;
  }

  private endShown(): void {
    this.addCurrency(currencyIn(this.shown));
    this.shown = '';
  }

  private addCurrency(currency: string): void {
    if (this.section.hasDigits) this.section.after ||= currency;
    else this.section.before ||= currency;
  }

  private endSection(): void {
    this.endShown();
    this.section.date = this.dateFormat();
    this.sections.push(this.section);
    this.section = { ...NOTHING };
    this.letters = '';
    this.isElapsed = false;
  }

  private dateFormat(): DateFormat | undefined {
    // Letters after the digits of a number are its unit: 0.0 h is no time.
    if (this.section.hasDigits) return undefined;
    if (this.isElapsed) return 'elapsed';
    const time = /[hs]/.test(this.letters);
    // An m beside hours or seconds is minutes: only with a day or a year is it a date too.
    const date = /[dy]/.test(this.letters) || (!time && this.letters.includes('m'));
    if (date) return time ? 'datetime' : 'date';
    return time ? 'time' : undefined;
  }
}

/** The number format `id`; `code` is what the workbook says it is, if it says. Undefined for one that changes nothing. */
export function numberFormat(id: number, code: string | undefined): NumberFormat | undefined {
  if (code === undefined) return builtinFormat(id);
  return code.length > MAX_CODE_CHARS ? undefined : new CodeReader(code).sections;
}

/** The section of `format` that is for `n`. The fourth is for text. */
function sectionFor(n: number, format: NumberFormat): Section | undefined {
  const [first, second, third] = format;
  const usual = [
    (x: number) => format.length < 2 || (format.length === 2 ? x >= 0 : x > 0),
    (x: number) => format.length === 2 || x < 0,
    () => true,
  ];
  return [first, second, third].find((section, i) => section && (section.isFor ?? usual[i])(n));
}

/** A number without the noise of how it is stored: 0.30000000000000004 is 0.3, as Excel's 15 digits show it. */
const withoutNoise = (n: number): string => String(Number(n.toPrecision(15)));

function numberText(written: string): string {
  const n = Number(written);
  return /^-?\d*$/.test(written) || !Number.isFinite(n) ? written : withoutNoise(n);
}

/** A currency's sign stands right before the number; a name, or anything after it, a space away. */
const beside = ({ before, after }: Section, number: string): string =>
  `${before}${/[\p{L}.]$/u.test(before) ? ' ' : ''}${number}${after && ` ${after}`}`;

/**
 * The number `written` in a cell as its format shows it: a date, a percentage or an amount of money. As it is stored
 * for any other format, and for one that quail doesn't know.
 */
export function shownNumber(written: string, format: NumberFormat | undefined, is1904: boolean): string {
  const n = Number(written);
  const section = format && Number.isFinite(n) ? sectionFor(n, format) : undefined;
  if (!section) return numberText(written);
  if (section.date) return dateText(n, section.date, is1904) ?? numberText(written);
  if (!section.hasDigits) return numberText(written);
  const number = section.percents ? withoutNoise(n * 100 ** section.percents) : numberText(written);
  const size = beside(section, number.replace(/^-/, '') + '%'.repeat(section.percents));
  return number.startsWith('-') ? `-${size}` : size;
}
