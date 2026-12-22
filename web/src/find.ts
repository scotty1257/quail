/**
 * Find in the page (Edit ▸ Find…, in the Quail app; a browser has its own): where a phrase is in what the page shows,
 * and the marks over it. It is the page's own rather than Electron's findInPage, which searches the whole window: that
 * finds the phrase in Find's own box and in the sidebar, counts them, and takes the focus as it steps. The marks are
 * CSS custom highlights, painted over the text with nothing added to it, so React's tree and a selection are untouched.
 */

/** The most matches kept: a letter or two in a long conversation has more than anyone steps through. */
export const MAX_MATCHES = 2000;

/** The highlight names app.css paints: every match, and the one the bar is on. */
const ALL = 'quail-find';
const CURRENT = 'quail-find-current';

/** Text the page holds and never shows as words to read: form fields, drawings, and what only a screen reader gets. */
const UNSEEN = 'script, style, noscript, template, textarea, select, svg, canvas, .sr-only, [aria-hidden="true"]';

/**
 * Where `query` is in the text `root` shows, in reading order: any case, with a run of spaces matching any other. A
 * match may run across inline elements (a coloured word in a code line, a link), never across blocks, lines of a table
 * or cells. Hidden text is left out, as is everything under `skip`.
 */
export function findMatches(root: Element, query: string, skip?: Element | null): Range[] {
  const pattern = queryPattern(query);
  if (!pattern) return [];
  const found: Range[] = [];
  let line = new InlineText();
  const endLine = () => {
    if (!line.empty) found.push(...line.matches(pattern, MAX_MATCHES - found.length));
    line = new InlineText();
  };
  const read = (el: Element): void => {
    if (found.length >= MAX_MATCHES || el === skip || el.matches(UNSEEN)) return;
    const { display, visibility } = getComputedStyle(el);
    // An element drawn as its contents has no box of its own, so checkVisibility would call it hidden.
    if (display !== 'contents' && !el.checkVisibility()) return;
    const isInline = display === 'inline' || display === 'contents';
    if (!isInline) endLine();
    if (el.tagName === 'BR') line.space();
    for (const child of el.childNodes) {
      if (child.nodeType === Node.ELEMENT_NODE) read(child as Element);
      else if (child.nodeType === Node.TEXT_NODE && visibility === 'visible') line.add(child as Text);
    }
    if (!isInline) endLine();
  };
  read(root);
  endLine();
  return found;
}

/** The pattern for a phrase as typed, or undefined for a blank one. A pattern keeps offsets; lower-casing may not. */
function queryPattern(query: string): RegExp | undefined {
  const words = query.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return undefined;
  return new RegExp(words.map((w) => w.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&')).join('\\s+'), 'giu');
}

/** The text of one block, gathered from its text nodes, that can say which node each character came from. */
class InlineText {
  private text = '';
  private readonly parts: { node: Text; start: number }[] = [];

  get empty(): boolean {
    return this.parts.length === 0;
  }
  add(node: Text): void {
    if (!node.data) return;
    this.parts.push({ node, start: this.text.length });
    this.text += node.data;
  }
  /** A line break: a space between the words around it. */
  space(): void {
    this.text += '\n';
  }
  matches(pattern: RegExp, limit: number): Range[] {
    const ranges: Range[] = [];
    for (const m of this.text.matchAll(pattern)) {
      if (ranges.length >= limit) break;
      const range = document.createRange();
      const first = this.at(m.index);
      // The end is found from the last character, so a match that ends a node doesn't reach into the next one.
      const last = this.at(m.index + m[0].length - 1);
      range.setStart(first.node, first.offset);
      range.setEnd(last.node, last.offset + 1);
      ranges.push(range);
    }
    return ranges;
  }
  private at(index: number): { node: Text; offset: number } {
    const part = this.parts.findLast((p) => p.start <= index) ?? this.parts[0];
    return { node: part.node, offset: index - part.start };
  }
}

/**
 * Which match to stand on after a search: the first at or after the one stood on before, else the first at or below
 * the top of what is in view, else the first. -1 with none.
 */
export function startingMatch(matches: readonly Range[], before: Range | undefined, top: number): number {
  if (matches.length === 0) return -1;
  if (before?.startContainer.isConnected) {
    const at = matches.findIndex((m) => m.compareBoundaryPoints(Range.START_TO_START, before) >= 0);
    return Math.max(0, at);
  }
  return Math.max(
    0,
    matches.findIndex((m) => m.getBoundingClientRect().bottom >= top),
  );
}

/** The match `by` steps on from `at` among `count`, going round at either end. */
export const stepMatch = (at: number, by: number, count: number): number =>
  count === 0 ? -1 : (((at + by) % count) + count) % count;

/** What the bar says: "3 of 12", "No matches", or nothing before anything is typed. */
export function countText(query: string, at: number, count: number): string {
  if (!query.trim()) return '';
  if (count === 0) return 'No matches';
  return `${at + 1} of ${count >= MAX_MATCHES ? `${MAX_MATCHES}+` : count}`;
}

/** Paints the matches, and the current one apart. Without any, or on closing, takes the marks away. */
export function paintMatches(matches: readonly Range[], current: Range | undefined): void {
  if (matches.length === 0) {
    CSS.highlights.delete(ALL);
    CSS.highlights.delete(CURRENT);
    return;
  }
  CSS.highlights.set(ALL, new Highlight(...matches));
  const on = new Highlight(...(current ? [current] : []));
  on.priority = 1;
  CSS.highlights.set(CURRENT, on);
}

/** Scrolls each scroller around a match just enough to bring it to the middle, when it is not in view already. */
export function revealMatch(match: Range): void {
  for (let el = match.startContainer.parentElement; el; el = el.parentElement) {
    const { overflowX, overflowY } = getComputedStyle(el);
    const box = el.getBoundingClientRect();
    const at = match.getBoundingClientRect();
    if (scrolls(overflowY) && el.scrollHeight > el.clientHeight && (at.top < box.top || at.bottom > box.bottom))
      el.scrollTop += (at.top + at.bottom - box.top - box.bottom) / 2;
    if (scrolls(overflowX) && el.scrollWidth > el.clientWidth && (at.left < box.left || at.right > box.right))
      el.scrollLeft += (at.left + at.right - box.left - box.right) / 2;
  }
}

const scrolls = (overflow: string) => overflow === 'auto' || overflow === 'scroll';
