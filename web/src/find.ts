/**
 * Find in the page (Edit ▸ Find…, in the Quail app; a browser has its own): where a phrase is in what the page shows,
 * and the marks over it. It is the page's own rather than Electron's findInPage, which searches the whole window: that
 * finds the phrase in Find's own box and in the sidebar, counts them, and takes the focus as it steps. The marks are
 * CSS custom highlights, painted over the text with nothing added to it, so React's tree and a selection are untouched.
 */

import { readerJumped } from './follow';

/** The most matches kept: a letter or two in a long conversation has more than anyone steps through. */
export const MAX_MATCHES = 2000;

/** The highlight names app.css paints: every match, and the one the bar is on. */
const ALL = 'quail-find';
const CURRENT = 'quail-find-current';

const openers = new Set<() => void>();

/** Opens the find bar from the page, as the menu's Find… does: the action search lists it. */
export function openFind(): void {
  for (const open of openers) open();
}

/** Listens for openFind; the returned function stops listening. */
export function onOpenFind(open: () => void): () => void {
  openers.add(open);
  return () => {
    openers.delete(open);
  };
}

/** Text the page holds and never shows as words to read: form fields, drawings, and what only a screen reader gets. */
export const UNSEEN =
  'script, style, noscript, template, textarea, select, svg, canvas, .sr-only, [aria-hidden="true"]';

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
 * Where a match stands, kept as its text node, the offset in it and its place in the count. A live Range won't do:
 * React gives a text node that grows its whole new text, and that moves every range in it to the node's start.
 */
export interface FindPlace {
  node: Node;
  offset: number;
  at: number;
}

export const placeOf = (match: Range, at: number): FindPlace => ({
  node: match.startContainer,
  offset: match.startOffset,
  at,
});

/**
 * Which match to stand on after a search: the first at or after the place stood on before, or when its text was drawn
 * again in new elements the one with the same number, for text streams in below it. Without such a place, the first at
 * or below the top of what is in view, else the first. -1 with none.
 */
export function startingMatch(matches: readonly Range[], before: FindPlace | undefined, top: number): number {
  if (matches.length === 0) return -1;
  if (before?.node.isConnected) {
    const place = document.createRange();
    place.setStart(before.node, Math.min(before.offset, before.node.nodeValue?.length ?? 0));
    return Math.max(
      0,
      matches.findIndex((m) => m.compareBoundaryPoints(Range.START_TO_START, place) >= 0),
    );
  }
  if (before && before.at < matches.length) return before.at;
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

/** How far inside a scroller a match should stand: the height of the fade under a conversation's top bar. */
const CLEAR_PX = 48;
/** The gap between the match and the find bar or the dock. */
const GAP_PX = 8;

/**
 * Scrolls each scroller around a match, when the match is not comfortably in the part of it that shows, to bring it to
 * the middle of that part: clear of the fade under the top bar, the find bar, and the dock with its cards. It jumps
 * rather than glides, as Find does in a browser, so Reduce Motion has nothing to stop. The move is the reader's, so a
 * transcript that is following a reply stays where Find put it.
 */
export function revealMatch(match: Range, bar?: Element | null): void {
  const start = match.startContainer.parentElement;
  const dock = start?.closest(DOCK);
  for (let el = start; el; el = el.parentElement) {
    // The dock floats over the transcript: its own text is in view wherever the transcript is.
    if (dock && !dock.contains(el)) return;
    const { overflowX, overflowY } = getComputedStyle(el);
    const at = match.getBoundingClientRect();
    const was = el.scrollTop;
    if (scrolls(overflowY) && el.scrollHeight > el.clientHeight) {
      const { top, bottom } = clearPart(el, bar);
      if (at.top < top || at.bottom > bottom) scrollBy(el, 0, (at.top + at.bottom - top - bottom) / 2);
    }
    const box = el.getBoundingClientRect();
    if (scrolls(overflowX) && el.scrollWidth > el.clientWidth && (at.left < box.left || at.right > box.right))
      scrollBy(el, (at.left + at.right - box.left - box.right) / 2, 0);
    if (el.scrollTop !== was) readerJumped(el);
  }
}

/** How many frames after a jump the match is looked after: rows the jump draws first take their real heights in them. */
const SETTLING_FRAMES = 3;

/** What says the reader is moving the page themselves. */
const READER_MOVES = ['wheel', 'keydown', 'pointerdown', 'touchmove'];

let settling: AbortController | undefined;

/**
 * revealMatch, and again over the next frames if the match left the part that shows: in the Quail app the rows around
 * it may never have been drawn (resting.ts), and as they take their real heights they push it away. It ends when the
 * page is scrolled otherwise, when the match's text is replaced (a reply streaming in), which leaves its range empty
 * or out of the page and at the place of nothing, and when another match is revealed.
 */
export function revealAndSettle(match: Range, bar?: Element | null): void {
  settling?.abort();
  const watch = new AbortController();
  settling = watch;
  for (const type of READER_MOVES)
    window.addEventListener(type, () => watch.abort(), { capture: true, passive: true, signal: watch.signal });
  let left = SETTLING_FRAMES;
  let scrolled = () => false;
  const reveal = () => {
    if (watch.signal.aborted) return;
    if (left-- < 0 || match.collapsed || !match.startContainer.isConnected || scrolled()) return watch.abort();
    revealMatch(match, bar);
    scrolled = scrolledSince(match);
    requestAnimationFrame(reveal);
  };
  reveal();
}

/**
 * Whether a box around the match has been scrolled since: it stands elsewhere at the same height. The browser moves it
 * too, to keep the reader's place, but only as what is in it changes height.
 */
function scrolledSince(match: Range): () => boolean {
  const boxes: { el: Element; top: number; height: number }[] = [];
  for (let el = match.startContainer.parentElement; el; el = el.parentElement)
    if (el.scrollTop !== 0) boxes.push({ el, top: el.scrollTop, height: el.scrollHeight });
  return () => boxes.some(({ el, top, height }) => el.scrollHeight === height && Math.abs(el.scrollTop - top) > 1);
}

/** What floats over a conversation's end: the composer and the cards docked on it (views/Conversation.tsx). */
const DOCK = '.dock';

/** The part of a scroller nothing covers, less a margin that a short one keeps small. */
function clearPart(scroller: Element, bar: Element | null | undefined): { top: number; bottom: number } {
  const box = scroller.getBoundingClientRect();
  const margin = Math.min(CLEAR_PX, box.height / 4);
  const covered = bar ? bar.getBoundingClientRect().bottom + GAP_PX : 0;
  const top = Math.max(box.top + margin, covered);
  const dock = scroller.querySelector(DOCK)?.getBoundingClientRect().top;
  const bottom = Math.min(box.bottom - margin, dock === undefined ? box.bottom : dock - GAP_PX);
  // A tall card can leave less than a line: the match then goes right under the top.
  return { top, bottom: Math.max(top, bottom) };
}

const scrollBy = (el: Element, left: number, top: number) => el.scrollBy({ left, top, behavior: 'instant' });

const scrolls = (overflow: string) => overflow === 'auto' || overflow === 'scroll';
