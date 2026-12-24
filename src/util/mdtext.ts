/**
 * What a model writes in Markdown that marked leaves as it found it: a named entity in prose and a bare `<br>`. The
 * terminal (src/ui/markdown.ts), the page (web/src/markdown.tsx) and the share export (src/interaction/share.ts) each
 * draw marked's tokens themselves, so all three ask here and an answer reads the same on each. Free of Node imports,
 * so the browser client can use it. Inline code and code blocks are never passed through: they show what was written.
 */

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
