import { isPlainLine, plainLabel } from './plainline';

/**
 * One source a search found, for the clients to link an answer's `[n]` to. A list of them is numbered by position,
 * 1 first, the same numbering the model was given (web_search's `1.`, grounding's `[1]`). The model never sees it.
 */
export interface Source {
  title: string;
  url: string;
}

/** The most sources one result carries: web_search returns at most 10 and grounding 5, so this is headroom. */
export const SOURCES_MAX = 20;
/** The longest title kept, in UTF-16 units; a longer one is cut with an ellipsis when the list is built. */
export const SOURCE_TITLE_MAX = 200;
/** The longest address a source may have, in UTF-16 units: about what browsers and search engines keep to. */
export const SOURCE_URL_MAX = 2048;
/** The most numbers one citation group may stand for, ranges expanded: `[1-500]` is not a citation. */
export const CITATION_MAX_NUMBERS = 20;

/**
 * Whether an address can be a source's link: http or https, within SOURCE_URL_MAX, with no user name or password
 * (`https://bank.example@evil.example/` reads as one site and goes to another), and written exactly as the URL parser
 * writes it, so no space, control character or reversed-direction mark can hide in it and what the page links to is
 * what a client shows.
 */
export function isSourceUrl(v: unknown): v is string {
  if (typeof v !== 'string' || v.length > SOURCE_URL_MAX) return false;
  let url: URL;
  try {
    url = new URL(v);
  } catch {
    return false;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  return !url.username && !url.password && url.href === v;
}

/** Whether a title can be shown: one line of plain text within SOURCE_TITLE_MAX. Empty is allowed. */
export const isSourceTitle = (v: unknown): v is string => isPlainLine(v, SOURCE_TITLE_MAX);

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function readSource(v: unknown): Source | undefined {
  if (!isRecord(v) || !Object.keys(v).every((k) => k === 'title' || k === 'url')) return undefined;
  return isSourceTitle(v.title) && isSourceUrl(v.url) ? { title: v.title, url: v.url } : undefined;
}

/**
 * The sources a frame, a saved message or a tool result carries, as a fresh copy, or undefined when any part is not
 * exactly a Source list. It fails closed, as readMapDisplay does: an unknown key, an address that is not a plain
 * http(s) link, a title with a control character, an empty list or one over SOURCES_MAX means no sources at all,
 * never a repaired list, because dropping one item would renumber the rest.
 */
export function readSources(value: unknown): Source[] | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > SOURCES_MAX) return undefined;
  const out: Source[] = [];
  for (const item of value) {
    const one = readSource(item);
    if (!one) return undefined;
    out.push(one);
  }
  return out;
}

/** An address as the URL parser writes it, or undefined when it can't be a source's link. */
function canonicalUrl(raw: string): string | undefined {
  try {
    const href = new URL(raw).href;
    return isSourceUrl(href) ? href : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The sources for a list of search hits, numbered as the hits are: titles made plain lines within SOURCE_TITLE_MAX,
 * addresses written in canonical form. It stops at the first hit whose address can't be a link (and at SOURCES_MAX),
 * so every number it keeps still names the hit the model was given under that number. Undefined when none is left.
 */
export function buildSources(hits: readonly { title: string; url: string }[]): Source[] | undefined {
  const out: Source[] = [];
  for (const hit of hits.slice(0, SOURCES_MAX)) {
    const url = canonicalUrl(hit.url);
    if (!url) break;
    out.push({ title: plainLabel(hit.title, SOURCE_TITLE_MAX), url });
  }
  return out.length ? out : undefined;
}

/** One citation marker in an answer: the text as written (`[1, 3]`) and the source numbers it names, in order. */
export interface Citation {
  raw: string;
  numbers: number[];
}

/** A piece of an answer's text: plain text, or a citation a client draws as links. */
export type CitationSegment = { kind: 'text'; text: string } | ({ kind: 'cite' } & Citation);

const NUMBER = '[1-9]\\d{0,2}';
const PART = `${NUMBER}(?:[ \\t]*[-–][ \\t]*${NUMBER})?`;
/**
 * `[1]`, `[1, 2]`, `[1-3]`, `[1–3]`, `[ 4 ]`: numbers from 1 to 999 without a leading zero, separated by commas, with
 * optional spaces. A group followed by `(` is a markdown link's text, not a citation.
 */
const GROUP = new RegExp(`\\[[ \\t]*${PART}(?:[ \\t]*,[ \\t]*${PART})*[ \\t]*\\](?!\\()`, 'g');

/** The numbers a group names, ranges expanded and repeats dropped, or undefined when it can't be a citation. */
function groupNumbers(raw: string, count: number): number[] | undefined {
  const numbers: number[] = [];
  for (const part of raw.slice(1, -1).split(',')) {
    const [from, to = from] = part.split(/[-–]/).map((n) => Number(n.trim()));
    if (to < from || numbers.length + (to - from + 1) > CITATION_MAX_NUMBERS) return undefined;
    for (let n = from; n <= to; n++) if (!numbers.includes(n)) numbers.push(n);
  }
  return numbers.every((n) => n <= count) ? numbers : undefined;
}

/**
 * An answer's text split into plain text and citation groups, for a renderer to link each `[n]` to source n. Only
 * groups whose every number is a source (1 to `count`) count: `[2024]`, `[0]` or `[7]` with five sources stay text.
 * The segments together are the text exactly. Call it on text leaves only, never on code, where `a[1]` is an index.
 */
export function findCitations(text: string, count: number): CitationSegment[] {
  const out: CitationSegment[] = [];
  let at = 0;
  const pushText = (piece: string) => {
    if (!piece) return;
    const last = out.at(-1);
    if (last?.kind === 'text') last.text += piece;
    else out.push({ kind: 'text', text: piece });
  };
  for (const match of text.matchAll(GROUP)) {
    const numbers = count > 0 ? groupNumbers(match[0], count) : undefined;
    if (!numbers) continue;
    pushText(text.slice(at, match.index));
    out.push({ kind: 'cite', raw: match[0], numbers });
    at = match.index + match[0].length;
  }
  pushText(text.slice(at));
  return out;
}

/** One link of a citation: the number as written and the source it names. */
export interface CitationLink {
  n: number;
  url: string;
  title: string;
}

/** The links of a citation group: one per number that has a source, in the group's order. */
export function citationLinks(citation: Pick<Citation, 'numbers'>, sources: readonly Source[]): CitationLink[] {
  return citation.numbers.flatMap((n) => {
    const source = n >= 1 ? sources[n - 1] : undefined;
    return source ? [{ n, url: source.url, title: source.title }] : [];
  });
}

/** A piece of a citation group as written: a number (`n`) a renderer links, or the brackets and separators between. */
export interface CitationPiece {
  text: string;
  n?: number;
}

/**
 * A citation group's raw text in pieces, so a renderer keeps the look the model wrote (`[1, 3]` stays `[1, 3]`) and
 * links only the numbers in it. In a range only the ends are written, so only they are links. Joined, the pieces are
 * the raw text exactly, which keeps a streaming answer's offsets where they were.
 */
export function citationPieces(raw: string): CitationPiece[] {
  return raw
    .split(/(\d+)/)
    .filter((text) => text !== '')
    .map((text) => (/^\d+$/.test(text) ? { text, n: Number(text) } : { text }));
}

/** A citation link's tooltip: the page's title and its site (`Quail facts (birds.example)`), or the site alone. */
export function citationTitle(source: Pick<Source, 'title' | 'url'>): string {
  let host = '';
  try {
    host = new URL(source.url).hostname.replace(/^www\./, '');
  } catch {}
  if (!source.title) return host;
  return host ? `${source.title} (${host})` : source.title;
}

/** What sourcesForAnswer reads of a Block, so that a list of them with fewer fields will do. */
type AnswerBlock = { kind: string; turnId?: string; sources?: Source[] };

/**
 * The sources an answer block's `[n]` refer to: those of the latest tool block with sources at or before it in the
 * same turn (the search the model read last before writing). Undefined when there is none, so the answer's brackets
 * stay text. A later search, or one in another turn, never counts.
 */
export function sourcesForAnswer(blocks: readonly AnswerBlock[], answerIndex: number): Source[] | undefined {
  const turnId = blocks[answerIndex]?.turnId;
  if (turnId === undefined) return undefined;
  for (let i = answerIndex; i >= 0 && blocks[i].turnId === turnId; i--) {
    const block = blocks[i];
    if (block.kind === 'tool' && block.sources) return block.sources;
  }
  return undefined;
}

/** What sourcesForItems reads of a terminal transcript item (src/ui/transcript.ts Item). */
type ItemLike = { kind: string; result?: { isError?: boolean; sources?: unknown } };

/**
 * The terminal's sourcesForAnswer: the sources of the latest successful tool item with readable sources at or before
 * `index`, going back no further than the owner's last message. The sources are read again, so a replayed or live
 * result is checked alike.
 */
export function sourcesForItems(items: readonly ItemLike[], index: number): Source[] | undefined {
  for (let i = Math.min(index, items.length - 1); i >= 0; i--) {
    const item = items[i];
    if (item.kind === 'user') return undefined;
    if (item.kind !== 'tool' || item.result?.isError) continue;
    const sources = readSources(item.result?.sources);
    if (sources) return sources;
  }
  return undefined;
}
