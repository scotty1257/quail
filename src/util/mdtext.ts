/**
 * What a model writes in Markdown that marked leaves as it found it: a named entity in prose, a bare `<br>` and a link
 * definition. The terminal (src/ui/markdown.ts), the page (web/src/markdown.tsx) and the share export
 * (src/interaction/share.ts) each draw marked's tokens themselves, so all three ask here and an answer reads the same on
 * each. Free of Node imports, so the browser client can use it. Inline code and code blocks are never passed through:
 * they show what was written.
 */

import type { Links, Marked, Token, Tokens } from 'marked';

const ENTITIES: Record<string, string> = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
  '&nbsp;': ' ',
};

/**
 * `text` with its entities as the characters they stand for, each decoded once (`&amp;lt;` is `&lt;`). The result is
 * text, never HTML: a renderer still escapes it, and checks an address after decoding it.
 */
export function decodeEntities(text: string): string {
  return text.replace(/&(amp|lt|gt|quot|#39|nbsp);/g, (entity) => ENTITIES[entity] ?? entity);
}

/**
 * Whether a piece of raw HTML is a line break and nothing else. Local models write `<br>` inside table cells, where
 * Markdown has no other way to break a line. It is the one tag the renderers follow; the rest shows as its source.
 */
export function isLineBreak(html: string): boolean {
  return /^<br\s*\/?>$/i.test(html.trim());
}

export const isLinkOrImage = (token: Token): boolean => token.type === 'link' || token.type === 'image';

/**
 * `tokens` with each link definition (`[d]: https://…`) that none of their links or images uses as a paragraph of its
 * own words. The renderers leave a used one out, since its address is on the link. An unused one says what is nowhere
 * else: a source the answer lists and never cites or, in the terminal, the address of a link in a block already printed,
 * since an answer is printed there a block at a time as it streams in. An address that an earlier definition has is not
 * said again; `above` are the definitions in the parts of the text before this one.
 */
export function keepUnusedDefinitions(tokens: Token[], marked: Pick<Marked, 'walkTokens'>, above: Links = {}): Token[] {
  // Asked for every chunk of an answer, which can be thousands of lines long: most have no definition.
  if (!tokens.some((token) => token.raw.includes(']:'))) return tokens;
  const definitions: Token[] = [];
  const linked = new Set<string>();
  marked.walkTokens(tokens, (token) => {
    if (token.type === 'def') definitions.push(token);
    else if (isLinkOrImage(token)) linked.add((token as Tokens.Link).href);
  });
  const given = new Set(Object.values(above).map((link) => link.href));
  for (const token of definitions) {
    const { href } = token as Tokens.Def;
    const repeated = given.has(href);
    given.add(href);
    if (repeated || linked.has(href)) continue;
    const words = token.raw.trim();
    Object.assign(token, { type: 'paragraph', text: words, tokens: [{ type: 'text', raw: words, text: words }] });
  }
  return tokens;
}
