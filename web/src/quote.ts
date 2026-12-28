import { composerAsks } from './composerask';
import { filledText } from './draft';
import { UNSEEN } from './find';

/*
 * Quoting part of an answer in the message box: which selections can be quoted, the words they give, and where the
 * button for it stands (views/QuoteButton.tsx). The action search and the app's right-click menu quote by the same
 * reading of the page's selection, so all three offer the same.
 */

/** What the box holds once `words` are quoted in it: after what it held, with a new line under them to write on. */
export const quotedAfter = (now: string, words: string): string =>
  `${filledText(now, { text: words.replace(/^/gm, '> '), append: true })}\n`;

/** A selection that can be quoted. */
export interface Quotable {
  words: string;
  /** The answer it is in, and the part of that it covers. */
  answer: Element;
  range: Range;
  /** It was drawn from its end back to its start, so that is where the pointer or the caret is. */
  backward: boolean;
}

/** Whether the page has a message box that takes a quote now (offerQuotes). */
let offered = false;

/** Lets answers be quoted until the function it returns is called. */
export function offerQuotes(): () => void {
  offered = true;
  return () => {
    offered = false;
  };
}

/**
 * What is selected, when it can be quoted: words of one finished answer and no others. A selection that takes in words
 * of another message, a card or the page around the transcript gives nothing, since half of what is selected would be
 * left out. One that only reaches past the answer does no harm: a triple click ends where the next message starts.
 */
export function quotable(): Quotable | undefined {
  const selection = document.getSelection();
  if (!offered || selection?.rangeCount !== 1 || selection.isCollapsed) return undefined;
  const whole = selection.getRangeAt(0);
  let found: Quotable | undefined;
  for (const answer of document.querySelectorAll('.transcript .assistant')) {
    if (!whole.intersectsNode(answer)) continue;
    const range = within(whole, answer);
    const words = wordsIn(range, answer);
    if (!words) continue;
    if (found) return undefined;
    const backward = selection.focusNode === whole.startContainer && selection.focusOffset === whole.startOffset;
    found = { words, answer, range, backward };
  }
  if (!found || found.answer.matches('.streaming') || hasWordsBeside(whole, found.answer)) return undefined;
  return found;
}

/** The words of the selection that can be quoted, if there is one. */
export const quotableWords = (): string | undefined => quotable()?.words;

/** Quotes `words` in the page's message box, which takes the focus. Whether there was a box that took them. */
export const quoteInMessage = (words = quotableWords()): boolean =>
  words !== undefined && composerAsks.ask({ quote: words });

/**
 * Whether the menu a right-click opens may offer a quote. On a Mac, a click beside what is selected selects the word
 * under it, but only once the page has heard of the click, so what the word is in answers for it. The app offers
 * nothing where no word gets selected. A menu asked for with the keyboard has no pointer, and is for the selection.
 */
export function canQuoteAt(click: Pick<PointerEvent, 'clientX' | 'clientY' | 'pointerType' | 'target'>): boolean {
  const selection = document.getSelection();
  const range = selection?.rangeCount && !selection.isCollapsed ? selection.getRangeAt(0) : undefined;
  if (click.pointerType === '' || (range && isOver(click, range))) return quotable() !== undefined;
  const { target } = click;
  if (!offered || !(target instanceof Element)) return false;
  // What KaTeX draws is hidden from a screen reader, as what the page adds is, but stands for what was written.
  if (target.closest(CONTROLS) && !target.closest('.math')) return false;
  return target.closest('.transcript .assistant:not(.streaming)') !== null;
}

/** Whether the pointer is over what `range` covers. */
const isOver = ({ clientX: x, clientY: y }: Pick<PointerEvent, 'clientX' | 'clientY'>, range: Range): boolean =>
  [...range.getClientRects()].some((r) => x >= r.left && x <= r.right && y >= r.top && y <= r.bottom);

/** Whether `range` holds words of the page that are no part of `answer`, or of the row of buttons under it. */
function hasWordsBeside(range: Range, answer: Element): boolean {
  const around = range.commonAncestorContainer;
  if (answer.contains(around)) return false;
  const root = around instanceof Element ? around : document.documentElement;
  return wordsIn(range, root, answer.closest('[data-message], .tool-run-aside') ?? answer) !== '';
}

/** The part of `range` that is in `el`. */
function within(range: Range, el: Element): Range {
  const part = document.createRange();
  part.selectNodeContents(el);
  if (range.compareBoundaryPoints(Range.START_TO_START, part) > 0) {
    part.setStart(range.startContainer, range.startOffset);
  }
  if (range.compareBoundaryPoints(Range.END_TO_END, part) < 0) part.setEnd(range.endContainer, range.endOffset);
  return part;
}

/** What the page adds to an answer's words: a code block's language and buttons, its line numbers, and Copy table. */
const CONTROLS = `${UNSEEN}, .code-head, button`;

/** The blocks that stand apart from what is before and after them; any other block only starts a line of its own. */
const APART = 'p, h1, h2, h3, h4, h5, h6, blockquote, pre, table, .math-display, :not(li) > :is(ul, ol)';

/**
 * The words of `root` that `range` covers, as copying them gives plain text: a code block's lines as they are, a
 * table's rows as lines with a tab between cells. A selection's own text will not do, for it has every formula twice,
 * once a sign to a line; here a formula is the TeX it was written in. `skip` and what is in it are left out.
 */
function wordsIn(range: Range, root: Element, skip?: Element): string {
  const text = new PlainText();
  const read = (node: Node): void => {
    if (node === skip || !range.intersectsNode(node)) return;
    if (node instanceof Text) text.add(coveredText(range, node), isPreformatted(node));
    else if (node instanceof HTMLBRElement) text.breakLine();
    else if (node instanceof Element && isWritten(node)) readElement(node);
  };
  const readElement = (el: Element): void => {
    const lines = linesAround(el);
    text.endLine(lines);
    if (el.matches('.math')) text.add(texOf(range, el), true);
    else if (el.matches('tr')) text.add(cellsOf(range, el), true);
    else for (const child of el.childNodes) read(child);
    text.endLine(lines);
  };
  read(root);
  return text.toString();
}

/** Whether an element shows words that somebody wrote. */
function isWritten(el: Element): boolean {
  // An element drawn as its contents has no box of its own, so checkVisibility would call it hidden.
  return !el.matches(CONTROLS) && (getComputedStyle(el).display === 'contents' || el.checkVisibility());
}

/** The line breaks before and after what is in `el`: none for words in a line, two for a block that stands apart. */
function linesAround(el: Element): number {
  if (/^(?:inline|contents|table-cell)/.test(getComputedStyle(el).display)) return 0;
  return el.matches(APART) ? 2 : 1;
}

/** The part of a text node that `range` covers. */
const coveredText = (range: Range, node: Text): string =>
  node.data.slice(
    node === range.startContainer ? range.startOffset : 0,
    node === range.endContainer ? range.endOffset : node.length,
  );

const isPreformatted = (node: Text): boolean => node.parentElement?.closest('pre') != null;

/** A formula's TeX, whole, when any of it is covered; KaTeX keeps it beside what it draws. */
function texOf(range: Range, math: Element): string {
  if (!within(range, math).toString().trim()) return '';
  return (math.querySelector('annotation') ?? math).textContent.trim();
}

/** The covered cells of a table's row. One that a selection only touches, at its edge, is not among them. */
function cellsOf(range: Range, row: Element): string {
  const cells = [...row.children].filter((cell) => range.intersectsNode(cell));
  const words = cells.map((cell) => wordsIn(range, cell).replace(/\s+/g, ' '));
  const isTouched = (at: number) =>
    !words[at] && [range.startContainer, range.endContainer].some((end) => cells[at]?.contains(end));
  return words.filter((_, at) => !isTouched(at)).join('\t');
}

/** Plain text as it is read off the page: a run of spaces is one, and blocks start lines. */
class PlainText {
  /** The text in pieces: trimming its end as one string would read all of it again for every line. */
  private parts: string[] = [];
  /** The line breaks and the space that go in before the next words, if any come. */
  private lines = 0;
  private space = false;

  /** Adds words; `asIs` keeps their own spaces and line breaks. */
  add(words: string, asIs: boolean): void {
    const said = asIs ? words : words.replace(/[ \t\r\n\f]+/g, ' ');
    if (!asIs && said.startsWith(' ')) this.space = true;
    this.put(asIs ? said : said.replace(/^ | $/g, ''));
    if (!asIs && said.endsWith(' ')) this.space = true;
  }

  /** A line break in the text: another after it leaves a blank line. */
  breakLine(): void {
    this.lines += 1;
  }

  /** What comes next starts a line, with a blank one before it for `lines` of 2. */
  endLine(lines: number): void {
    this.lines = Math.max(this.lines, lines);
  }

  /** The text, without the blank lines and the spaces around it; its first line keeps its indentation. */
  toString(): string {
    return this.parts
      .join('')
      .replace(/^(?:[^\S\n]*\n)+/, '')
      .trimEnd();
  }

  private put(words: string): void {
    if (!words) return;
    if (this.parts.length > 0 && this.lines > 0) this.startLine();
    else if (this.parts.length > 0 && this.space) this.parts.push(' ');
    this.lines = 0;
    this.space = false;
    this.parts.push(words);
  }

  private startLine(): void {
    let last = this.parts.pop();
    while (last !== undefined && !last.trimEnd()) last = this.parts.pop();
    this.parts.push((last ?? '').trimEnd(), '\n'.repeat(this.lines));
  }
}

/** An edge-to-edge box in the window, as getBoundingClientRect gives one. */
type Box = Pick<DOMRect, 'left' | 'top' | 'right' | 'bottom'>;

/** How far the button stands from the line it is for, in pixels. */
const GAP_PX = 6;

/**
 * Where the button's left and top edges go for a selection drawn as `lines`, from top to bottom: under the last line of
 * those in the `room` there is, or above the first for one that was drawn backward, so it is beside the pointer or the
 * caret and never in the selection's way. It takes the other side when it does not fit there, and stays in the room.
 * A line shows from `seenFrom` on, which is above the room: words can be read in the fade under the top bar, where the
 * button would be faded too. Undefined with no line in view.
 */
export function quotePlace(
  lines: readonly Box[],
  o: { size: { width: number; height: number }; room: Box; seenFrom: number; backward: boolean },
): { left: number; top: number } | undefined {
  const { size, room } = o;
  const seen = lines.filter((l) => l.bottom > o.seenFrom && l.top < room.bottom);
  const end = seen.at(o.backward ? 0 : -1);
  if (!end) return undefined;
  // A line is drawn in a box for each piece of it: a link, a word in bold.
  const pieces = seen.filter((l) => l.top < end.bottom && l.bottom > end.top);
  const middle = (Math.min(...pieces.map((l) => l.left)) + Math.max(...pieces.map((l) => l.right))) / 2;
  const above = end.top - GAP_PX - size.height;
  const below = end.bottom + GAP_PX;
  const [first, other] = o.backward ? [above, below] : [below, above];
  const fits = (top: number) => top >= room.top && top + size.height <= room.bottom;
  const clamp = (at: number, from: number, to: number) => Math.max(from, Math.min(at, to));
  return {
    left: clamp(middle - size.width / 2, room.left, room.right - size.width),
    top: clamp(fits(first) || !fits(other) ? first : other, room.top, room.bottom - size.height),
  };
}

/** How long a selection stands still before the button comes up, so it is never there while one is being drawn. */
const SETTLES_MS = 250;

/**
 * Calls `show` with the selection once it has settled, and with nothing as soon as there is none or the primary button
 * goes down to draw another. A selection that grows from the keyboard keeps what is shown until it settles too. A press
 * for which `isOwn` holds is the Quote button's. Returns the way to stop.
 */
export function watchQuotable(
  show: (now: Quotable | undefined) => void,
  isOwn: (target: EventTarget | null) => boolean,
): () => void {
  let pressed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const settle = () => {
    clearTimeout(timer);
    timer = setTimeout(() => !pressed && show(quotable()), SETTLES_MS);
  };
  const hide = () => {
    clearTimeout(timer);
    show(undefined);
  };
  const onSelection = () => (document.getSelection()?.isCollapsed === false ? settle() : hide());
  const onDown = (e: PointerEvent) => {
    if (e.button !== 0 || isOwn(e.target)) return;
    pressed = true;
    hide();
  };
  const onUp = () => {
    if (!pressed) return;
    pressed = false;
    settle();
  };
  // Selected words that are dragged away end their press with dragend, and Control with a click, on a Mac, with a menu.
  const ends = ['pointerup', 'dragend', 'contextmenu'] as const;
  document.addEventListener('selectionchange', onSelection);
  window.addEventListener('pointerdown', onDown, true);
  for (const type of ends) window.addEventListener(type, onUp, true);
  return () => {
    clearTimeout(timer);
    document.removeEventListener('selectionchange', onSelection);
    window.removeEventListener('pointerdown', onDown, true);
    for (const type of ends) window.removeEventListener(type, onUp, true);
  };
}
