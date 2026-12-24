import { convert, type DomNode, type FormatCallback } from 'html-to-text';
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
  const first = truncate(text, Math.max(max * 0.6, max - rest.length));
  return `${first}\n\n[The rest of the page:]\n\n${truncate(rest, max - first.length)}`;
}

/** The page's `<title>` on one line, with its entities (`&amp;`, `&mdash;`) as characters. */
export function pageTitle(html: string): string {
  const title = html.match(/<title[^>]*>([^<]*)<\/title>/i)?.[1] ?? '';
  return convert(title, { wordwrap: false }).replace(/\s+/g, ' ').trim();
}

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
  convert(`<${ROOT}>${html}`, atRoot(take));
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
