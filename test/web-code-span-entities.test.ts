import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { renderMarkdown } from '../src/ui/markdown';
import { Markdown } from '../web/src/markdown';

/** What the page reads: the tags taken away and React's escaping undone, once. */
const shown = (text: string) =>
  renderToStaticMarkup(createElement(Markdown, { text }))
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'")
    .replace(/&amp;/g, '&');

describe('inline code in an answer', () => {
  it('shows the characters that were written, entities included', () => {
    expect(shown('In HTML write `&lt;` for a less-than sign.')).toBe('In HTML write &lt; for a less-than sign.');
    expect(shown('Replace `&` with `&amp;`.')).toBe('Replace & with &amp;.');
  });

  it('shows them in the terminal too', () => {
    expect(renderMarkdown('Write `&lt;` here.', 80).replace(/\x1b\[[0-9;]*m/g, '')).toContain('Write &lt; here.');
  });
});
