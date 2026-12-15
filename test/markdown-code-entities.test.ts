import { stripVTControlCharacters } from 'node:util';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { renderMarkdown } from '../src/ui/markdown';
import { Markdown } from '../web/src/markdown';

const html = (text: string) => renderToStaticMarkup(createElement(Markdown, { text }));
const plain = (text: string) => stripVTControlCharacters(renderMarkdown(text, 80));

describe('inline code keeps entity text literal', () => {
  it('web renderer shows &lt; and &amp; in code spans as written', () => {
    const out = html('In HTML write `&lt;` for less-than and `&amp;` for ampersand.');
    expect(out).toContain('<code>&amp;lt;</code>');
    expect(out).toContain('<code>&amp;amp;</code>');
  });

  it('terminal renderer shows &lt; and &amp; in code spans as written', () => {
    const out = plain('Write `&lt;` here and `&amp;` there.');
    expect(out).toContain('Write &lt; here');
    expect(out).toContain('and &amp; there');
  });

  it('ordinary prose keeps its existing entity handling', () => {
    expect(plain('a &lt; b &amp; c')).toContain('a < b & c');
    expect(html('a &lt; b &amp; c')).toContain('a &amp;lt; b &amp;amp; c');
  });
});
