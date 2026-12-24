/**
 * What a fetched page says about itself, for its page card (src/interaction/card.ts). Everything here is the page's
 * own words and hostile: the tags are read by a scanner that only moves forward, because a regular expression made to
 * accept quoted attributes can be driven to quadratic time by a page of a few megabytes.
 */
import { convert } from 'html-to-text';
import { isWeatherDate } from '../interaction/weather';

/** `url` is where the fetch ended; `published` is YYYY-MM-DD. The card builder trims the strings to its caps. */
export interface PageMeta {
  url: string;
  site: string;
  title: string;
  description?: string;
  published?: string;
}

/** The most of one value that is read, far past what a card shows, so decoding a huge one costs nothing. */
const MAX_VALUE = 4000;

/** A tag worth stopping at. Scripts and styles are stops so that what they hold is not taken for tags. */
const TAG = /<(meta|time|script|style)(?=[\s/>])/iy;
const CLOSERS: Record<string, RegExp> = { script: /<\/script/gi, style: /<\/style/gi };
/** One attribute, its value double-quoted, single-quoted, bare or missing. */
const ATTRIBUTE = /[\s/]*([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>]+)))?/y;

interface Tag {
  name: string;
  attributes: Map<string, string>;
}

/** The attributes from `from` on and where they end. The first of a repeated name counts, as in a browser. */
function attributesAt(html: string, from: number): { attributes: Map<string, string>; end: number } {
  const attributes = new Map<string, string>();
  let end = from;
  ATTRIBUTE.lastIndex = from;
  for (let m = ATTRIBUTE.exec(html); m; m = ATTRIBUTE.exec(html)) {
    const name = m[1].toLowerCase();
    if (!attributes.has(name)) attributes.set(name, (m[2] ?? m[3] ?? m[4] ?? '').slice(0, MAX_VALUE));
    end = ATTRIBUTE.lastIndex;
  }
  return { attributes, end };
}

/** Where the text after a comment, script or style starts, or the end of the page when it is never closed. */
function after(html: string, closer: RegExp, from: number): number {
  closer.lastIndex = from;
  return closer.exec(html) ? closer.lastIndex : html.length;
}

/** The page's `<meta>` and `<time>` tags in order, leaving out any in a comment, script or style. */
function* headTags(html: string): Generator<Tag> {
  let at = html.indexOf('<');
  while (at >= 0) {
    let next = at + 1;
    TAG.lastIndex = at;
    const name = TAG.exec(html)?.[1].toLowerCase();
    if (html.startsWith('<!--', at)) {
      next = after(html, /-->/g, at + 4);
    } else if (name && CLOSERS[name]) {
      next = after(html, CLOSERS[name], TAG.lastIndex);
    } else if (name) {
      const { attributes, end } = attributesAt(html, TAG.lastIndex);
      yield { name, attributes };
      next = end;
    }
    at = html.indexOf('<', next);
  }
}

/** An attribute or title as the reader sees it, every entity decoded by the converter that reads the page's text. */
function decoded(raw: string | undefined): string | undefined {
  const escaped = raw?.slice(0, MAX_VALUE).replace(/</g, '&lt;');
  return (escaped && convert(escaped, { wordwrap: false }).replace(/\s+/g, ' ').trim()) || undefined;
}

/** The day a timestamp names, when it starts with a real calendar date. */
function calendarDate(raw: string | undefined): string | undefined {
  const day = raw?.match(/^\s*(\d{4}-\d{2}-\d{2})(?!\d)/)?.[1];
  return isWeatherDate(day) ? day : undefined;
}

/** The first non-blank content of each `property` or `name`, and the first `<time>` that names a real day. */
function collected(html: string): { metas: Map<string, string>; time?: string } {
  const metas = new Map<string, string>();
  let time: string | undefined;
  for (const { name, attributes } of headTags(html)) {
    if (name === 'time') {
      time ??= calendarDate(attributes.get('datetime'));
      continue;
    }
    const key = (attributes.get('property') ?? attributes.get('name'))?.toLowerCase();
    const content = attributes.get('content');
    if (key && content?.trim() && !metas.has(key)) metas.set(key, content);
  }
  return { metas, time };
}

/**
 * What a page says about itself: Open Graph first, then the plain tags, then what the address says. `title` is the
 * `<title>` as written, if there is one.
 */
export function pageMeta(html: string, url: URL, title: string | undefined): PageMeta {
  const { metas, time } = collected(html);
  const description = decoded(metas.get('og:description')) ?? decoded(metas.get('description'));
  const published = calendarDate(metas.get('article:published_time')) ?? time;
  return {
    url: url.href,
    site: decoded(metas.get('og:site_name')) ?? url.hostname.replace(/^www\./, ''),
    title: decoded(title) ?? url.href,
    ...(description ? { description } : {}),
    ...(published ? { published } : {}),
  };
}
