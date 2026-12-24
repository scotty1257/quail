import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { highlight } from '../web/src/highlight';
import { Markdown, safeHref } from '../web/src/markdown';
import { codeBlockText, codeLines, copyLabel, tokenRanges } from '../web/src/views/CodeBlock';

const html = (text: string) => renderToStaticMarkup(createElement(Markdown, { text }));
/** The text a browser's textContent would read from static markup: the tags dropped, React's escapes undone. */
const textOf = (markup: string) =>
  markup
    .replace(/<[^>]*>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');

describe('renderMarkdown', () => {
  it('hostile markup is inert', () => {
    const hostile = [
      '<script>alert(1)</script>',
      '<img src=x onerror=alert(1)>',
      '[x](javascript:alert(1))',
      '<a href="data:text/html,<script>alert(1)</script>">click</a>',
      '<div onclick="alert(1)">raw block</div>\n\nafter',
      '![pic](javascript:alert(1))',
      '[y](JaVaScRiPt:alert(1))',
      '<iframe src="https://evil.example"></iframe>',
    ];
    for (const text of hostile) {
      const out = html(text);
      expect(out, text).not.toMatch(/<script|<img|<iframe|<div onclick/i);
      expect(out, text).not.toMatch(/<[^>]*\son\w+=/i);
      expect(out, text).not.toMatch(/href="(javascript|data):/i);
    }
    expect(html('<script>alert(1)</script>')).toContain('&lt;script&gt;');
  });

  it('renders headings, lists, tables, code fences and links', () => {
    const out = html(
      [
        '# Title',
        '',
        'Some **bold**, *soft* and `code`.',
        '',
        '- one',
        '- two',
        '',
        '1. first',
        '',
        '| a | b |',
        '|---|---|',
        '| 1 | 2 |',
        '',
        '```ts',
        'const x = 1 < 2;',
        '```',
        '',
        '[docs](https://example.com/docs) and <mailto:me@example.com>',
      ].join('\n'),
    );
    expect(out).toContain('<h1 dir="auto">Title</h1>');
    expect(out).toContain('<strong>bold</strong>');
    expect(out).toContain('<em>soft</em>');
    expect(out).toContain('<code dir="ltr">code</code>');
    expect(out).toMatch(/<ul dir="auto"><li>one<\/li><li>two<\/li><\/ul>/);
    expect(out).toContain('<ol dir="auto">');
    expect(out).toMatch(/<table>.*<th>a<\/th>.*<td>2<\/td>/);
    expect(out).toMatch(/<pre[^>]*><code[^>]*>const x = 1 &lt; 2;<\/code><\/pre>/);
    expect(out).toContain('href="https://example.com/docs"');
    expect(out).toContain('rel="noreferrer noopener"');
  });

  it('allows only http, https and mailto links', () => {
    expect(safeHref('https://a.example/x')).toBe('https://a.example/x');
    expect(safeHref('mailto:me@example.com')).toBe('mailto:me@example.com');
    for (const bad of [
      'javascript:alert(1)',
      ' javascript:x',
      'data:text/html,x',
      'vbscript:x',
      'file:///etc/passwd',
      '//evil.example',
    ]) {
      expect(safeHref(bad), bad).toBeUndefined();
    }
  });

  it('wraps a fence with its language, a Copy button and the code as one plain text node', () => {
    const out = html('```ts\nconst x = 1 < 2;\n```');
    expect(out).toContain('<span class="code-lang">ts</span>');
    expect(out).toMatch(/<button[^>]*aria-label="Copy code"/);
    expect(out).toMatch(/<code[^>]*>const x = 1 &lt; 2;<\/code>/);
    expect(html('```\nplain\n```')).toContain('<span class="code-lang">text</span>');
  });

  it('numbers the lines of a block of two or more beside the code, in a column that holds no text', () => {
    const code = 'const a = 1;\nconst b = a < 2;\n\nconst c = 3;';
    const out = html(`\`\`\`ts\n${code}\n\`\`\``);
    expect(out).toContain(`<div class="code-lines" aria-hidden="true">${'<span></span>'.repeat(4)}</div>`);
    // The numbers are the stylesheet's, so the block's text, which cuts are measured on, is the code alone.
    expect(textOf(out)).toBe(codeBlockText(code, 'ts'));
    // The code itself is still one plain text node, for the highlight ranges and a selection.
    expect(out).toMatch(/<code[^>]*>const a = 1;\nconst b = a &lt; 2;\n\nconst c = 3;<\/code>/);
    // A one-line block has nothing to number, and a number before a command could be read as part of it.
    expect(html('```sh\nnpm test\n```')).not.toContain('code-lines');
  });

  it("counts a block's lines as the page draws them: a newline at the very end starts none", () => {
    expect(codeLines('')).toBe(0);
    expect(codeLines('a')).toBe(1);
    expect(codeLines('a\nb')).toBe(2);
    expect(codeLines('a\nb\n')).toBe(2);
    expect(codeLines('a\n\nb')).toBe(3);
    expect(codeLines('\n')).toBe(1);
  });

  it('names the copy button Copied while the tick shows', () => {
    expect(copyLabel(false)).toBe('Copy code');
    expect(copyLabel(true)).toBe('Copied');
  });

  it('finds the offsets of the tokens to colour', () => {
    expect(tokenRanges(highlight('const x = 1;', 'ts'))).toEqual([
      { kind: 'keyword', start: 0, end: 5 },
      { kind: 'number', start: 10, end: 11 },
    ]);
  });
});

describe('a task list', () => {
  it.each([
    ['tight', '- [x] Write the test\n- [ ] Fix the bug'],
    ['loose', '- [x] Write the test\n\n- [ ] Fix the bug'],
  ])('keeps the marker on its item’s line in a %s list', (_, text) => {
    const out = html(text);
    expect(out).not.toMatch(/<li[^>]*><p>\s*<\/p>/);
    expect(out).not.toMatch(/<\/p>Write|<p>\[x\]/);
    expect(out).toMatch(/<li class="task">(<p>)?<input[^>]*checked=""[^>]*\/>\s*Write the test/);
    expect(out).toMatch(/<li class="task">(<p>)?<input(?![^>]*checked)[^>]*\/>\s*Fix the bug/);
    expect(out).not.toContain('[x]');
  });

  it('leaves an ordinary bullet list alone', () => {
    expect(html('- one\n- two')).toBe('<div class="md"><ul dir="auto"><li>one</li><li>two</li></ul></div>');
  });
});
