import { stripVTControlCharacters } from 'node:util';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { renderMarkdown } from '../src/ui/markdown';
import { Markdown } from '../web/src/markdown';

/*
 * The words a reader sees of a Markdown text, on one line, from each of quail's two renderers. For a test that both
 * show the same.
 */

const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();

/** What the terminal shows, and `quail` in a shell: wide enough that no line wraps. */
export const shownInTerminal = (markdown: string): string =>
  oneLine(stripVTControlCharacters(renderMarkdown(markdown, 100_000)));

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', '#x27': "'" };

/** What the page shows. With `links`, a link is written `<a:address>words</a>`. */
export function shownOnPage(markdown: string, o: { links?: boolean } = {}): string {
  const html = renderToStaticMarkup(createElement(Markdown, { text: markdown }));
  const kept = o.links ? html.replace(/<a href="([^"]*)"[^>]*>(.*?)<\/a>/g, '\u0001a:$1\u0002$2\u0001/a\u0002') : html;
  const words = kept
    .replace(/<\/?(?:div|ul|li|p|br|h\d)\b[^>]*>/g, ' ')
    .replace(/<[^>]*>/g, '')
    .replace(/&(amp|lt|gt|quot|#x27);/g, (_, name: string) => ENTITIES[name]);
  return oneLine(words.replace(/\u0001/g, '<').replace(/\u0002/g, '>'));
}
