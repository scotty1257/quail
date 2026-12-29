import { JoinedText, type Raise, raised } from './raised';
import type { Attributes } from './xml';

/**
 * Equations of Word and PowerPoint (`m:oMath`) on one line: `(1)/(2)`, `x^2`, `∑_(i=1)^10 (i)`. Their parts stand
 * beside each other in the file, so without this a half would read 12.
 */

/** Stands where an equation has something that isn't known here: its digits run together would be a wrong number. */
const UNKNOWN = " [a part of an equation that quail can't show] ";

/** The deepest a part can be. Real equations have five or so levels. */
const MAX_DEPTH = 60;

/** One element while it is read, with what its children came to. */
interface Part {
  name: string;
  /** All its children's text, one after the other. */
  whole: JoinedText;
  children: { name: string; text: string }[];
  /** What its properties say (`chr`, `begChr`, `type`), by their names. The elements inside those share it. */
  settings: Map<string, string>;
  isSettings: boolean;
}

/** Elements that only hold the ones in them. */
const HOLDERS = new Set(
  'oMath r t num den e sup sub deg fName lim box borderBox ins moveTo sdt sdtContent hyperlink smartTag'.split(' '),
);

/** Whether `text` is one pair of brackets with all of the rest inside: `(a+b)`, and not `(a)/(b)`. */
function isBracketed(text: string): boolean {
  if (!text.startsWith('(') || !text.endsWith(')')) return false;
  let depth = 0;
  for (let i = 0; i < text.length - 1; i++) {
    if (text[i] === '(') depth++;
    else if (text[i] === ')' && --depth === 0) return false;
  }
  return true;
}

const bracketed = (text: string) => (isBracketed(text) ? text : `(${text})`);
/** What a power or an index stands at: a word or number as it is, anything longer in brackets. */
const base = (text: string) => (/^[\p{L}\p{N}.,]*$/u.test(text) ? text : bracketed(text));

const child = (part: Part, name: string) => part.children.find((c) => c.name === name)?.text.trim() ?? '';
const all = (part: Part, name: string) => part.children.filter((c) => c.name === name).map((c) => c.text.trim());
const setting = (part: Part, name: string, usual: string) => part.settings.get(name) ?? usual;
const raisedChild = (part: Part, mark: Raise, name: string) => raised(mark, child(part, name));

/** A sign over or under what it belongs to, as the character that puts it there. */
function withSign(part: Part, sign: string): string {
  const e = child(part, 'e');
  return ([...e].length === 1 ? e : bracketed(e)) + sign;
}

/** How each structure is written on one line. */
const WRITTEN: ReadonlyMap<string, (part: Part) => string> = new Map([
  [
    'f',
    (p) =>
      setting(p, 'type', 'bar') === 'noBar'
        ? `(${child(p, 'num')} over ${child(p, 'den')})`
        : `(${child(p, 'num')})/(${child(p, 'den')})`,
  ],
  ['sSup', (p) => base(child(p, 'e')) + raisedChild(p, '^', 'sup')],
  ['sSub', (p) => base(child(p, 'e')) + raisedChild(p, '_', 'sub')],
  ['sSubSup', (p) => base(child(p, 'e')) + raisedChild(p, '_', 'sub') + raisedChild(p, '^', 'sup')],
  ['sPre', (p) => `${raisedChild(p, '_', 'sub')}${raisedChild(p, '^', 'sup')} ${base(child(p, 'e'))}`],
  ['limLow', (p) => base(child(p, 'e')) + raisedChild(p, '_', 'lim')],
  ['limUpp', (p) => base(child(p, 'e')) + raisedChild(p, '^', 'lim')],
  ['rad', (p) => (child(p, 'deg') ? `root(${child(p, 'deg')}, ${child(p, 'e')})` : `sqrt(${child(p, 'e')})`)],
  [
    'nary',
    (p) =>
      `${setting(p, 'chr', '∫')}${raisedChild(p, '_', 'sub')}${raisedChild(p, '^', 'sup')} ${bracketed(child(p, 'e'))}`,
  ],
  ['d', (p) => setting(p, 'begChr', '(') + all(p, 'e').join(setting(p, 'sepChr', '|')) + setting(p, 'endChr', ')')],
  ['func', (p) => child(p, 'fName') + bracketed(child(p, 'e'))],
  ['m', (p) => `[${all(p, 'mr').join('; ')}]`],
  ['mr', (p) => all(p, 'e').join(', ')],
  ['eqArr', (p) => all(p, 'e').join('; ')],
  ['groupChr', (p) => bracketed(child(p, 'e'))],
  ['acc', (p) => withSign(p, setting(p, 'chr', '\u0302'))],
  ['bar', (p) => withSign(p, setting(p, 'pos', 'bot') === 'top' ? '\u0305' : '\u0332')],
]);

function written(part: Part, depth: number): string {
  if (HOLDERS.has(part.name)) return part.whole.text;
  const write = WRITTEN.get(part.name);
  if (write && depth <= MAX_DEPTH) return write(part);
  return part.whole.text.trim() ? UNKNOWN : '';
}

/** Reads one equation. It gets every element, text and end from its `oMath` on, until `close` says that it is whole. */
export class Equation {
  private readonly parts: Part[] = [];
  private result = '';

  open(name: string, a: Attributes): void {
    const parent = this.parts.at(-1);
    if (parent?.isSettings) parent.settings.set(name, a.get('val') ?? 'on');
    const isSettings = parent !== undefined && (parent.isSettings || name.endsWith('Pr'));
    const settings = isSettings ? parent.settings : new Map<string, string>();
    this.parts.push({ name, whole: new JoinedText(), children: [], settings, isSettings });
  }

  text(text: string): void {
    const part = this.parts.at(-1);
    // An & marks where the lines of a set of equations line up.
    if (part?.name === 't') part.whole.add(text.replaceAll('&', ''));
  }

  /** The end of an element. True when it was the equation's own. */
  close(): boolean {
    const part = this.parts.pop();
    if (!part) return true;
    const parent = this.parts.at(-1);
    const text = part.isSettings ? '' : written(part, this.parts.length);
    if (!parent) this.result = text;
    else if (!part.isSettings) {
      parent.children.push({ name: part.name, text });
      parent.whole.add(text);
    }
    return this.parts.length === 0;
  }

  /** The equation on one line. */
  whole(): string {
    return this.result.replace(/ {2,}/g, ' ').trim();
  }
}
