import type { OfficePackage } from './package';

/** One level of a Word list: how its items are numbered. */
interface Level {
  start: number;
  /** `decimal`, `lowerLetter`, `bullet`… as Word names them. */
  format: string;
  /** What stands before an item, with `%1` for the number of the first level: `%1.%2.` or `(%3)`. */
  text: string;
}

/** A list as paragraphs name it: the levels it takes from a template, those it has itself, and those it starts anew. */
interface List {
  template: string;
  own: Map<number, Level>;
  starts: Map<number, number>;
}

/** The levels a list can have. */
export const MAX_LEVELS = 9;

/** More than stands before any real item; a longer one would be written again for every paragraph of its list. */
const MAX_LABEL_CHARS = 100;

const ROMAN: [number, string][] = [
  [1000, 'm'],
  [900, 'cm'],
  [500, 'd'],
  [400, 'cd'],
  [100, 'c'],
  [90, 'xc'],
  [50, 'l'],
  [40, 'xl'],
  [10, 'x'],
  [9, 'ix'],
  [5, 'v'],
  [4, 'iv'],
  [1, 'i'],
];

function roman(n: number): string {
  let rest = n;
  let out = '';
  for (const [value, letters] of ROMAN)
    while (rest >= value) {
      out += letters;
      rest -= value;
    }
  return out;
}

/** Word's letters: z is followed by aa, bb and cc. */
const letters = (n: number) => String.fromCharCode(97 + ((n - 1) % 26)).repeat(Math.ceil(n / 26));

/** The number `n` as a list's `format` writes it; in digits where that is unknown or would get absurdly long. */
function numberAs(n: number, format: string): string {
  if (n < 1 || n > 500) return String(n);
  if (format === 'lowerLetter') return letters(n);
  if (format === 'upperLetter') return letters(n).toUpperCase();
  if (format === 'lowerRoman') return roman(n);
  if (format === 'upperRoman') return roman(n).toUpperCase();
  return String(n);
}

/**
 * The numbers of a Word document's lists. The file holds only which list and level a paragraph is in; the number that
 * people see and refer to ("see 4.2") has to be counted along.
 */
export class ListNumbers {
  private readonly templates = new Map<string, Map<number, Level>>();
  private readonly lists = new Map<string, List>();
  /** The last number given at each level, for each template: lists that share one go on counting together. */
  private readonly counts = new Map<string, (number | undefined)[]>();
  private readonly begun = new Set<string>();

  constructor(pack: OfficePackage, part: string | undefined) {
    if (part !== undefined) this.read(pack, part);
  }

  private read(pack: OfficePackage, part: string): void {
    let template: Map<number, Level> | undefined;
    let list: List | undefined;
    let at = 0;
    pack.read(part, {
      open: (name, a) => {
        const value = a.get('val') ?? '';
        if (name === 'abstractNum') this.templates.set(a.get('abstractNumId') ?? '', (template = new Map()));
        if (name === 'num')
          this.lists.set(a.get('numId') ?? '', (list = { template: '', own: new Map(), starts: new Map() }));
        if (name === 'abstractNumId' && list) list.template = value;
        if (name === 'lvl' || name === 'lvlOverride') at = Number(a.get('ilvl') ?? 0);
        if (name === 'startOverride') list?.starts.set(at, Number(value) || 0);
        const levels = list ? list.own : template;
        if (name === 'lvl') levels?.set(at, { start: 1, format: 'decimal', text: '' });
        const level = levels?.get(at);
        if (!level) return;
        if (name === 'start') level.start = Number(value) || 0;
        if (name === 'numFmt') level.format = value;
        if (name === 'lvlText') level.text = value.slice(0, MAX_LABEL_CHARS);
      },
    });
  }

  /**
   * What stands before the next paragraph of list `id` at `level`, counted from 0: `-` for a bullet, else its number as
   * the list writes it. Undefined when it isn't in a list; the list 0 takes a paragraph out of its style's.
   */
  next(id: string, level: number): string | undefined {
    if (id === '0' || id === '') return undefined;
    const list = this.lists.get(id);
    const template = list && this.templates.get(list.template);
    const levelAt = (at: number) => list?.own.get(at) ?? template?.get(at);
    const own = levelAt(level);
    if (!list || !own || own.format === 'bullet') return '-';
    const counts = this.counts.get(list.template) ?? [];
    this.counts.set(list.template, counts);
    if (!this.begun.has(id)) {
      this.begun.add(id);
      for (const at of list.starts.keys()) counts[at] = undefined;
    }
    const startOf = (at: number) => list.starts.get(at) ?? levelAt(at)?.start ?? 1;
    const last = counts[level];
    counts[level] = last === undefined ? startOf(level) : last + 1;
    counts.length = level + 1; // the levels below start again
    if (own.format === 'none') return undefined;
    return own.text.replace(/%([1-9])/g, (_, digit) => {
      const at = Number(digit) - 1;
      return numberAs(counts[at] ?? startOf(at), levelAt(at)?.format ?? 'decimal');
    });
  }
}
