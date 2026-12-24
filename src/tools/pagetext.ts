import { convert, type DomNode, type FormatCallback } from 'html-to-text';
import { writtenTitle } from './pagemeta';
import { truncate } from './registry';

/** What stands beside a page's content. */
const BESIDE = new Set(['nav', 'aside', 'footer']);

/** What has nothing to read. Not `form`: ASP.NET WebForms wraps a whole page in one, so only its controls go. */
const NOT_READ = new Set(['img', 'script', 'style', 'select', 'textarea', 'button', 'datalist']);

const isMain = (el: DomNode) => el.name === 'main' || el.attribs?.role === 'main';
const isArticle = (el: DomNode) => el.name === 'article';

/** The parts of a page that usually have its content, narrowest first. */
const PARTS = [
  { name: 'article', matches: isArticle },
  { name: 'main part', matches: isMain },
];

/** The readable text of an HTML page in about `max` characters, and how many words all of the page's text has. */
export function pageText(html: string, max: number): { text: string; words: number } {
  const body = readableBody(parsePage(html));
  const whole = renderText(body);
  return { text: whole.length <= max ? whole : partFirst(body, whole, max), words: whole.match(/\S+/g)?.length ?? 0 };
}

/**
 * About `max` characters of a page whose text, `whole`, is longer. The middle would be cut, which is where the article
 * sits between a large menu and the related links, so the part with the page's content comes first: alone when what
 * stands around it is mostly links, and otherwise with the rest of the page after it, as far as that fits (#365). The
 * text says so whenever something was left out.
 */
function partFirst(body: DomNode[], whole: string, max: number): string {
  const part = contentPart(body);
  if (!part) return truncate(whole, max);
  const text = renderText(part.nodes);
  const left = whole.length - text.length;
  if (left < max / 100) return truncate(whole, max);
  if (part.alone) {
    const note = `[Only the ${part.name} of this page is shown. About ${left.toLocaleString('en-US')} characters around it are left out.]`;
    return `${note}\n\n${truncate(text, max)}`;
  }
  const rest = renderText(without(body, new Set(part.nodes)));
  // The article is what the page was opened for, so what follows it gets what is left, and a tenth at least.
  const first = truncate(text, Math.max(max * 0.9, max - rest.length));
  return `${first}\n\n[The rest of the page:]\n\n${truncate(rest, max - first.length)}`;
}

/** The page's `<title>` on one line, with its entities (`&amp;`, `&mdash;`) as characters. */
export const pageTitle = (html: string): string =>
  convert(writtenTitle(html) ?? '', { wordwrap: false })
    .replace(/\s+/g, ' ')
    .trim();

/**
 * The part of a page to read first, with the page's headline when that stands outside it, or undefined when no part
 * stands out. Articles that hold little of the running text are teasers beside a story, unless the headline is in them.
 *
 * `alone` says that the rest is not worth reading: at most a fifth of the running text, as with menus and related links.
 * Beside several articles it is next to nothing, since they may be cards under a short story. A part with less than a
 * twentieth of all text is never alone: a list of links may be what the page is for.
 */
function contentPart(body: DomNode[]): { name: string; nodes: DomNode[]; alone: boolean } | undefined {
  const headline = find(body, isH1)[0];
  const all = sizeOf(body);
  const parts = PARTS.flatMap(({ name, matches }) => {
    const found = find(body, matches);
    if (!found.length) return [];
    const size = sizeOf(found);
    const leftOut = all.prose - size.prose;
    const headed = !!headline && ancestors(headline).some((el) => found.includes(el));
    return [
      {
        name,
        nodes: headed || !headline ? found : find(body, (el) => el === headlineBlock(headline) || matches(el)),
        alone: leftOut <= (found.length > 1 ? 200 : all.prose / 5) && size.text >= all.text / 20,
        leads: headed || size.prose >= all.prose / 2,
      },
    ];
  });
  return parts.find((p) => p.alone) ?? parts.find((p) => p.leads);
}

const isH1 = (el: DomNode) => el.name === 'h1';

/** The header a headline stands in, with the byline and the date, or the headline itself. */
const headlineBlock = (h1: DomNode) => ancestors(h1).find(isHeader) ?? h1;

/** The elements around one, innermost first. */
function ancestors(el: DomNode): DomNode[] {
  const out: DomNode[] = [];
  for (let up = el.parent; up; up = up.parent) out.push(up);
  return out;
}

/** The elements that match, in page order, without looking inside one that does. */
const find = (nodes: DomNode[], matches: (el: DomNode) => boolean): DomNode[] =>
  nodes.flatMap((n) => (matches(n) ? [n] : find(n.children ?? [], matches)));

/** How many characters of text the elements hold, and how many of them outside links, which are what menus are made of. */
function sizeOf(nodes: DomNode[]): { text: number; prose: number } {
  const size = { text: 0, prose: 0 };
  const add = (n: DomNode, inLink: boolean): void => {
    const length = n.type === 'text' ? (n.data ?? '').trim().length : 0;
    size.text += length;
    if (!inLink) size.prose += length;
    for (const child of n.children ?? []) add(child, inLink || n.name === 'a');
  };
  for (const n of nodes) add(n, false);
  return size;
}

/** The nodes without the ones in `out`, at any depth. Changes the elements that held them. */
function without(nodes: DomNode[], out: Set<DomNode>): DomNode[] {
  return nodes.filter((n) => {
    if (out.has(n)) return false;
    if (n.children) n.children = without(n.children, out);
    return true;
  });
}

/**
 * The page's body without what isn't read: scripts and controls, menus, sidebars and footers, and the site's own
 * header. A header in a story or with the page's headline stays, for its headline, date and key points. An element that
 * holds the main part always stays: it is a `<nav>` that was never closed.
 */
function readableBody(page: DomNode[]): DomNode[] {
  const holdsMain = new Set(find(page, isMain).flatMap(ancestors));
  const drop = (nodes: DomNode[], unwanted: (el: DomNode) => boolean): DomNode[] =>
    without(nodes, new Set(find(nodes, (el) => !holdsMain.has(el) && unwanted(el))));
  const bodies = find(page, (el) => el.name === 'body');
  const body = drop(bodies.length ? bodies : page, (el) => BESIDE.has(el.name ?? '') || NOT_READ.has(el.name ?? ''));
  const headline = find(body, isH1)[0];
  const inStory = (el: DomNode) => ancestors(el).some((up) => isArticle(up) || isMain(up));
  const siteHeader = headline && ancestors(headline).find((el) => isHeader(el) && !holdsMain.has(el) && !inStory(el));
  if (siteHeader && mostlyLinks(siteHeader)) siteHeader.children = [headline];
  const kept = drop(body, (el) => isHeader(el) && el !== siteHeader && !inStory(el));
  return drop(kept, (el) => isLongMenu(el) && ancestors(el).some(isHeader));
}

const isHeader = (el: DomNode) => el.name === 'header';

/** Whether links hold more than half of an element's text, as in a menu. */
function mostlyLinks(el: DomNode): boolean {
  const { text, prose } = sizeOf([el]);
  return prose < text / 2;
}

/** Whether a list is a long one of links, such as the 200 languages in the header of a Wikipedia article. */
const isLongMenu = (el: DomNode) => el.name === 'ul' && sizeOf([el]).text > 500 && mostlyLinks(el);

/** A name no page uses, for the element that hands the page's elements over. */
const ROOT = 'quail-page';

/** What html-to-text does with the root element. It takes and gives only text, but a formatter sees the elements. */
const atRoot = (format: FormatCallback) => ({
  wordwrap: false as const,
  baseElements: { selectors: [ROOT] },
  formatters: { root: format },
  selectors: [
    { selector: ROOT, format: 'root' },
    { selector: 'a', options: { ignoreHref: true } },
  ],
});

/** The page's elements. */
function parsePage(html: string): DomNode[] {
  let page: DomNode[] = [];
  const take: FormatCallback = (root) => {
    page = root.children;
  };
  convert(`<${ROOT}>${capNesting(html)}`, atRoot(take));
  return page;
}

/** The text of elements parsePage returned. */
function renderText(nodes: DomNode[]): string {
  const text = convert(
    `<${ROOT}></${ROOT}>`,
    atRoot((_, walk, builder) => walk(nodes, builder)),
  );
  return text.replace(/\n{3,}/g, '\n\n').trim();
}

/** How deep elements may nest. Browsers stop at 512 too. */
const MAX_NESTING = 500;

/** Elements with no content, so an opening tag of one nests nothing. */
const VOID = new Set(
  'area base basefont br col command embed frame hr img input isindex keygen link meta param source track wbr'.split(
    ' ',
  ),
);

/** Elements whose content is text up to their closing tag, whatever `<` stands in it. */
const RAW_TEXT = new Set(['script', 'style', 'title', 'textarea']);

/** The open elements that an opening tag ends, as the parser does it, since these are often left open. */
const ENDS: Record<string, string[]> = {
  p: ['p'],
  li: ['li'],
  dt: ['dt', 'dd'],
  dd: ['dt', 'dd'],
  option: ['option'],
  tr: ['tr', 'th', 'td'],
  th: ['th'],
  td: ['thead', 'th', 'td'],
  tbody: ['thead', 'tbody'],
};

/** Where the first match at or after `from` ends, or -1. */
function endOf(html: string, what: RegExp, from: number): number {
  what.lastIndex = from;
  return what.test(html) ? what.lastIndex : -1;
}

/** Where the tag ends whose name ends at `from`, or -1. A `>` in a quoted attribute doesn't end it. */
function tagEnd(html: string, from: number): number {
  const next = /=\s*(["'])|>/g;
  next.lastIndex = from;
  for (let m = next.exec(html); m; m = next.exec(html)) {
    if (!m[1]) return next.lastIndex;
    const close = html.indexOf(m[1], next.lastIndex);
    if (close < 0) return -1;
    next.lastIndex = close + 1;
  }
  return -1;
}

/**
 * The page with the tags of elements nested deeper than MAX_NESTING replaced by a space, so their text stays. The
 * parser takes time with the square of the nesting, and html-to-text runs out of stack: a page of 500 KB in which no
 * tag is closed stopped quail for six seconds (#495).
 */
export function capNesting(html: string): string {
  const open: string[] = [];
  const opened = new Map<string, number>();
  const pop = () => {
    const name = open.pop() ?? '';
    opened.set(name, (opened.get(name) ?? 1) - 1);
  };
  const kept: string[] = [];
  let from = 0;
  const tag = /<(?:!--|(\/?)([a-z][^\s/>]*))/gi;
  for (let m = tag.exec(html); m; m = tag.exec(html)) {
    const name = m[2]?.toLowerCase();
    const end = name ? tagEnd(html, tag.lastIndex) : endOf(html, /-->/g, tag.lastIndex);
    if (end < 0) break;
    tag.lastIndex = end;
    if (!name || VOID.has(name)) continue;
    const closing = m[1] !== '';
    if (RAW_TEXT.has(name)) {
      const after = closing ? end : endOf(html, new RegExp(`</${name}`, 'gi'), end);
      if (after < 0) break;
      tag.lastIndex = after;
      continue;
    }
    let tooDeep: boolean;
    if (closing) {
      if (!opened.get(name)) continue;
      while (open.at(-1) !== name) pop();
      tooDeep = open.length > MAX_NESTING;
      pop();
    } else {
      while (ENDS[name]?.includes(open.at(-1) ?? '')) pop();
      open.push(name);
      opened.set(name, (opened.get(name) ?? 0) + 1);
      tooDeep = open.length > MAX_NESTING;
    }
    if (!tooDeep) continue;
    kept.push(html.slice(from, m.index), ' ');
    from = end;
  }
  return from ? kept.join('') + html.slice(from) : html;
}
