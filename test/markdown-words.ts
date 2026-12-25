import { stripVTControlCharacters } from 'node:util';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { renderMarkdown } from '../src/ui/markdown';
import { Markdown } from '../web/src/markdown';

/*
 * The words a reader sees of a Markdown text, on one line, from each of quail's two renderers. For a test that both
 * show the same.
 */

/** `text` as the two below give it: each run of white space, a line break too, is one space. */
export const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();

/** Words someone may save, each with something in it that Markdown would read as its own. */
export const SAVED_WORDS = [
  'Likes *green* tea and **strong** coffee',
  'Calls the file _notes_ or __init__.py, never snake_case',
  'Types `npm test`, and ``` before code',
  'Writes <b>bold</b> and <!-- notes -->',
  'Reads &amp; and &lt; as they are, R&D too',
  'Keeps [x](y), ![x](y), [x][y], [ ] and [1]',
  '# is the first key of the code',
  '- is how lists start',
  '+ and > start a line too',
  '1. is the first step',
  '2) is the second',
  'First line\nsecond line',
  'First line\n\n- third line\n===\n:--',
  'Splits with a | b\n| - | - |',
  'Pays $x$ or $5 and $10, never \\(x\\) or \\[y\\]',
  'Stores things in C:\\temp\\',
  'Strikes ~~this~~ and ~that~',
];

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
