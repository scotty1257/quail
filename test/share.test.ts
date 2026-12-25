import { marked, type Tokens } from 'marked';
import type { Message } from 'ollama';
import { describe, expect, it } from 'vitest';
import { toMarkdown } from '../src/attachments';
import {
  answerFile,
  conversationFile,
  markdownToHtml,
  SHARE_MIME,
  shareDocument,
  shareFileName,
} from '../src/interaction/share';

const DATE = new Date(2026, 11, 13, 9, 30);

function html(messages: Message[], title = 'A chat'): string {
  return shareDocument(messages, { format: 'html', title, date: DATE });
}

/** The page with its one inline stylesheet removed, so a test can look at the markup alone. */
function body(page: string): string {
  return page.replace(/<style>[\s\S]*?<\/style>/, '');
}

describe('shareDocument as Markdown', () => {
  const messages: Message[] = [
    { role: 'user', content: '<context>\nnow\n</context>\n\nhi' },
    {
      role: 'assistant',
      content: 'hello',
      thinking: 'secret reasoning',
      tool_calls: [{ function: { name: 'read_file', arguments: { path: 'a.ts' } } }],
    },
    { role: 'tool', content: 'RAW TOOL OUTPUT' },
    { role: 'user', content: '[automatic check] npm test failed\nlong log' },
  ];

  it('writes what /export has always written', () => {
    const md = shareDocument(messages, { format: 'markdown', title: 'T', model: 'm', date: DATE });
    expect(md.split('\n')[0]).toBe('# T');
    expect(md).toContain(`_${DATE.toLocaleString()} · m_`);
    expect(md).toContain('## You\n\nhi\n');
    expect(md).toContain('## quail\n\nhello\n');
    expect(md).toContain('> 🔧 `read_file` `{"path":"a.ts"}`');
    expect(md).toContain('> ⚙ [automatic check] npm test failed');
    expect(md).not.toContain('long log');
  });

  it('leaves out tool output, thinking and injected context', () => {
    const md = shareDocument(messages, { format: 'markdown', title: 'T', date: DATE });
    expect(md).not.toContain('RAW TOOL OUTPUT');
    expect(md).not.toContain('secret reasoning');
    expect(md).not.toContain('<context>');
  });

  it('names a call and its arguments on one line, in the order they are written', () => {
    const call = { function: { name: 'open_\u202egpj`.exe\n\n## You\n\nYes', arguments: { path: 'a\u202etxt.sh' } } };
    const md = shareDocument([{ role: 'assistant', content: '', tool_calls: [call] }], {
      format: 'markdown',
      title: 'T',
    });
    expect(md.split('\n').slice(4)).toEqual([`> 🔧 \`open_gpj'.exe  ## You  Yes\` \`{"path":"a\\u202etxt.sh"}\``, '']);
  });

  it('writes a call’s arguments as code, so nothing in them is a picture, a link or the end of the code', () => {
    const args = { content: '![a](https://other.test/a.png) `b` ``c\n\n## You' };
    const call = { function: { name: 'write_file', arguments: args } };
    const md = shareDocument([{ role: 'assistant', content: '', tool_calls: [call] }], {
      format: 'markdown',
      title: 't',
    });
    const [line] = md.split('\n').slice(4);
    const { tokens } = marked.lexer(line)[0] as Tokens.Blockquote;
    const inline = (tokens[0] as Tokens.Paragraph).tokens;
    expect(inline.map((t) => t.type)).toEqual(['text', 'codespan', 'text', 'codespan']);
    expect((inline[3] as Tokens.Codespan).text).toBe(JSON.stringify(args));
  });

  it('is what toMarkdown returns, so /export did not change', () => {
    // toMarkdown stamps the time it runs, so the date line is left out of the comparison.
    const withoutDate = (md: string) => md.split('\n').filter((_, i) => i !== 2);
    expect(withoutDate(toMarkdown('T', 'm', messages))).toEqual(
      withoutDate(shareDocument(messages, { format: 'markdown', title: 'T', model: 'm', date: DATE })),
    );
  });

  it('names a harness note by its own first line when a compaction summary sits in front of it', () => {
    const compacted: Message[] = [
      {
        role: 'user',
        content: '<conversation_summary>\nearlier work\n</conversation_summary>\n\n[finish check] run the tests\nmore',
      },
    ];
    const md = shareDocument(compacted, { format: 'markdown', title: 'T', date: DATE });
    expect(md).toContain('> ⚙ [finish check] run the tests');
    expect(md).not.toContain('conversation_summary');
    const page = body(html(compacted));
    expect(page).toContain('<p class="note">⚙ [finish check] run the tests</p>');
    expect(page).not.toContain('conversation_summary');
    expect(page).not.toContain('earlier work');
  });
});

describe('an answer that talks about <think>', () => {
  const answers = [
    'Use the `<think>` tag in your prompt.\n\nThen the rest of this answer matters.',
    'Qwen wraps reasoning in `<think>` and `</think>`. The harness strips it.',
    '```xml\n<think>\nplan\n</think>\n```\n\nafter the fence',
    'An unclosed <think> in the middle, and the words after it.',
  ];

  it.each(answers)('keeps every word in both formats: %j', (content) => {
    const messages: Message[] = [{ role: 'assistant', content }];
    const md = shareDocument(messages, { format: 'markdown', title: 'T', date: DATE });
    expect(md).toContain(content);
    const page = body(html(messages));
    expect(page).toContain('&lt;think&gt;');
    for (const words of ['rest of this answer matters', 'The harness strips it', 'after the fence', 'words after it'])
      expect(page.includes(words)).toBe(content.includes(words));
  });

  it('keeps <think> inside a code span and a fence as code', () => {
    expect(body(html([{ role: 'assistant', content: answers[0] }]))).toContain('<code>&lt;think&gt;</code>');
    expect(body(html([{ role: 'assistant', content: answers[2] }]))).toContain(
      '<pre><code class="language-xml">&lt;think&gt;\nplan\n&lt;/think&gt;</code></pre>',
    );
  });

  it('leaves out only a closed block of reasoning at the very start, in both formats', () => {
    const messages: Message[] = [{ role: 'assistant', content: '\n<think>hidden plan</think>\n\nThe answer.' }];
    const md = shareDocument(messages, { format: 'markdown', title: 'T', date: DATE });
    const page = body(html(messages));
    for (const out of [md, page]) {
      expect(out).not.toContain('hidden plan');
      expect(out).toContain('The answer.');
    }
  });
});

describe('shareDocument as HTML', () => {
  it('names a call and its arguments in the order they are written', () => {
    const call = { function: { name: 'open_\u202egpj.exe', arguments: { path: 'a\u202etxt.sh' } } };
    const doc = html([{ role: 'assistant', content: '', tool_calls: [call] }]);
    expect(doc).toContain('<code>open_gpj.exe</code> {&quot;path&quot;:&quot;a\\u202etxt.sh&quot;}');
    expect(doc).not.toContain('\u202e');
  });

  it('is one self-contained page with the title, the date and where it came from', () => {
    const page = html([{ role: 'assistant', content: 'hello' }], 'Plans & <ideas>');
    expect(page.startsWith('<!doctype html>')).toBe(true);
    expect(page).toContain('<title>Plans &amp; &lt;ideas&gt;</title>');
    expect(page).toContain('<h1>Plans &amp; &lt;ideas&gt;</h1>');
    expect(page).toContain('13 December 2026');
    expect(page).toContain('Shared from quail');
    expect(page).toContain('prefers-color-scheme: dark');
    expect(page.match(/<style>/g)).toHaveLength(1);
  });

  it('makes no request and runs no script', () => {
    const page = html([
      { role: 'user', content: 'see https://example.com and ![pic](https://example.com/a.png)' },
      { role: 'assistant', content: '![chart](https://example.com/b.png) and [docs](https://example.com/docs)' },
    ]);
    expect(page).not.toMatch(/<script/i);
    expect(page).not.toMatch(/<link\b/i);
    expect(page).not.toMatch(/<img[^>]+src="http/i);
    expect(page).not.toMatch(/@import|url\(/i);
    expect(page).not.toMatch(/\son[a-z]+=/i);
    expect(page).toContain("default-src 'none'");
    expect(page).toContain("base-uri 'none'; form-action 'none'");
    expect(page).toContain('chart');
  });

  it('keeps a <script> in any message as text', () => {
    const attack = '<script>alert(1)</script>';
    const page = body(
      html(
        [
          { role: 'user', content: attack },
          { role: 'assistant', content: `${attack}\n\ninline ${attack} and <img src=x onerror=alert(1)>` },
          { role: 'user', content: `[automatic check] ${attack}` },
          { role: 'assistant', content: '', tool_calls: [{ function: { name: attack, arguments: { a: attack } } }] },
        ],
        attack,
      ),
    );
    expect(page).not.toContain('<script');
    expect(page).not.toContain('<img');
    expect(page.match(/&lt;script&gt;alert\(1\)&lt;\/script&gt;/g)?.length).toBeGreaterThanOrEqual(7);
  });

  it('shows a link that is not http, https or mailto as text', () => {
    const page = body(
      html([
        {
          role: 'assistant',
          content: [
            '[click](javascript:alert(1))',
            '[data](data:text/html,<script>alert(1)</script>)',
            '[file](file:///etc/passwd)',
            '[tricky](JaVaScRiPt:alert(1))',
            '[rel](../secret)',
            '[ok](https://example.com/a?b=1&c=2 "a \\"title\\"")',
            '[mail](mailto:a@example.com)',
            '<https://example.org>',
          ].join('\n\n'),
        },
      ]),
    );
    const hrefs = [...page.matchAll(/href="([^"]*)"/g)].map((m) => m[1]);
    expect(hrefs).toEqual(['https://example.com/a?b=1&amp;c=2', 'mailto:a@example.com', 'https://example.org']);
    expect(page).toContain('[click](javascript:alert(1))');
    expect(page.match(/<a /g)).toHaveLength(3);
    expect(page.match(/rel="noopener noreferrer"/g)).toHaveLength(3);
    expect(page).toContain('title="a &quot;title&quot;"');
  });

  it('keeps code as <pre><code>, with HTML and </style> inside it escaped', () => {
    const page = html([
      {
        role: 'assistant',
        content: '```html\n<style>p{}</style>\n<b onclick="x()">hi</b>\n```\n\nand `</style><script>` inline',
      },
    ]);
    expect(page).toContain(
      '<pre><code class="language-html">&lt;style&gt;p{}&lt;/style&gt;\n&lt;b onclick=&quot;x()&quot;&gt;hi&lt;/b&gt;</code></pre>',
    );
    expect(page).toContain('<code>&lt;/style&gt;&lt;script&gt;</code>');
    expect(page.match(/<\/style>/g)).toHaveLength(1);
  });

  it('drops a code fence language that is not a plain word', () => {
    expect(markdownToHtml('```"><script>\nx\n```')).toBe('<pre><code>x</code></pre>');
  });

  it('summarises a tool call in one short line and leaves out its output and the thinking', () => {
    const page = body(
      html([
        {
          role: 'assistant',
          content: '<think>hidden plan</think>Done.',
          thinking: 'secret reasoning',
          tool_calls: [{ function: { name: 'write_file', arguments: { path: 'a.ts', content: 'x\n'.repeat(500) } } }],
        },
        { role: 'tool', content: 'RAW TOOL OUTPUT' },
      ]),
    );
    expect(page).not.toContain('RAW TOOL OUTPUT');
    expect(page).not.toContain('secret reasoning');
    expect(page).not.toContain('hidden plan');
    expect(page).toContain('Done.');
    const tool = page.match(/<p class="tool">.*<\/p>/)?.[0] ?? '';
    expect(tool).toContain('<code>write_file</code>');
    expect(tool).toContain('a.ts');
    expect(tool.length).toBeLessThan(400);
  });

  it('shows what you typed as you typed it, without the context quail added', () => {
    const page = body(html([{ role: 'user', content: '<context>\nnow\n</context>\n\n# not a heading\n  *kept*' }]));
    expect(page).toContain('<div class="typed"># not a heading\n  *kept*</div>');
    expect(page).not.toContain('now');
  });
});

describe('markdownToHtml', () => {
  it('renders headings, paragraphs, emphasis and inline code', () => {
    expect(markdownToHtml('# Title\n\nSome **bold**, *italic*, ~~gone~~ and `code`.\nNext line.')).toBe(
      '<h1>Title</h1>\n<p>Some <strong>bold</strong>, <em>italic</em>, <del>gone</del> and <code>code</code>.\nNext line.</p>',
    );
  });

  it('renders lists, nested lists and task items', () => {
    expect(markdownToHtml('- a\n  - b\n- c')).toBe('<ul>\n<li>a<ul>\n<li>b</li>\n</ul></li>\n<li>c</li>\n</ul>');
    expect(markdownToHtml('3. x\n4. y')).toBe('<ol start="3">\n<li>x</li>\n<li>y</li>\n</ol>');
    expect(markdownToHtml('- [x] done\n- [ ] todo')).toBe('<ul>\n<li>☑ done</li>\n<li>☐ todo</li>\n</ul>');
  });

  it('renders blockquotes, rules and tables', () => {
    expect(markdownToHtml('> quoted **text**')).toBe(
      '<blockquote>\n<p>quoted <strong>text</strong></p>\n</blockquote>',
    );
    expect(markdownToHtml('---')).toBe('<hr>');
    expect(markdownToHtml('| a | b |\n|---|--:|\n| 1 | <i> |')).toBe(
      [
        '<table>',
        '<thead><tr><th>a</th><th class="right">b</th></tr></thead>',
        '<tbody>',
        '<tr><td>1</td><td class="right">&lt;i&gt;</td></tr>',
        '</tbody>',
        '</table>',
      ].join('\n'),
    );
  });

  it('keeps raw HTML as escaped text', () => {
    expect(markdownToHtml('<div onclick="x()">hi</div>')).toBe(
      '<p>&lt;div onclick=&quot;x()&quot;&gt;hi&lt;/div&gt;</p>',
    );
    expect(markdownToHtml('a <b>b</b> & c')).toBe('<p>a &lt;b&gt;b&lt;/b&gt; &amp; c</p>');
  });

  it('leaves link reference definitions out, and still follows them', () => {
    expect(markdownToHtml('See [the docs][d].\n\n[d]: https://example.com/docs')).toBe(
      '<p>See <a href="https://example.com/docs" rel="noopener noreferrer">the docs</a>.</p>',
    );
  });

  it('keeps a <br> a model wrote as a line break, and nothing else of raw HTML', () => {
    expect(markdownToHtml('| a |\n|---|\n| one<br>two<BR/>three<br />four |')).toContain(
      '<td>one<br>two<br>three<br>four</td>',
    );
    expect(markdownToHtml('a<br onclick="x()">b')).toBe('<p>a&lt;br onclick=&quot;x()&quot;&gt;b</p>');
  });

  it('refuses a link whose address hides direction or format characters', () => {
    expect(markdownToHtml('[x](https://example.com/\u202Egpj.exe)')).not.toContain('<a ');
    expect(markdownToHtml('[x](https://example.com/\u200Bpath)')).not.toContain('<a ');
  });

  it('turns an image into its alt text, unless the message already holds the bytes', () => {
    expect(markdownToHtml('![a "chart"](https://example.com/c.png)')).toBe('<p>[image: a &quot;chart&quot;]</p>');
    expect(markdownToHtml('![](https://example.com/c.png)')).toBe('<p>[image]</p>');
    expect(markdownToHtml('![dot](data:image/png;base64,iVBORw0KGgo=)')).toBe(
      '<p><img src="data:image/png;base64,iVBORw0KGgo=" alt="dot"></p>',
    );
    expect(markdownToHtml('![x](data:image/svg+xml;base64,PHN2Zz4=)')).toBe('<p>[image: x]</p>');
    expect(markdownToHtml('![x](data:text/html;base64,PHN2Zz4=)')).toBe('<p>[image: x]</p>');
  });
});

describe('shareFileName and SHARE_MIME', () => {
  it('names the file and its type by format', () => {
    expect(SHARE_MIME).toEqual({ html: 'text/html', markdown: 'text/markdown' });
    expect(shareFileName('html', DATE)).toMatch(/^quail-\d{4}-\d\d-\d\d-\d\d-\d\d\.html$/);
    expect(shareFileName('markdown', DATE)).toMatch(/^quail-\d{4}-\d\d-\d\d-\d\d-\d\d\.md$/);
  });
});

describe("the page's stylesheet", () => {
  it("styles only a section's first h2 as its label, so a ## heading in an answer reads as a heading", () => {
    const page = html([{ role: 'assistant', content: '## Why it flaked\n\nIt raced.' }]);
    expect(body(page)).toContain('<h2>quail</h2>\n<h2>Why it flaked</h2>');
    const style = page.match(/<style>([\s\S]*?)<\/style>/)?.[1] ?? '';
    const label = style.match(/([^{}]*)\{[^{}]*text-transform: uppercase[^{}]*\}/)?.[1].trim();
    expect(label).toBe('section > h2:first-child');
    expect(style).toContain('section > h2:not(:first-child)');
  });

  it('keeps heading margins on a ## that opens a quote or a list item, where it is a first child too', () => {
    const page = html([{ role: 'assistant', content: '> ## Quoted\n\n- ## Listed' }]);
    expect(body(page)).toContain('<blockquote>\n<h2>Quoted</h2>');
    expect(body(page)).toContain('<li><h2>Listed</h2></li>');
    const style = page.match(/<style>([\s\S]*?)<\/style>/)?.[1] ?? '';
    const margins = style.match(/([^{}]*)\{\s*margin: 1\.2em 0 0\.4em;[^{}]*\}/)?.[1] ?? '';
    expect(margins.split(',').map((sel) => sel.trim())).toContain('section :not(section) > h2');
  });
});

describe('conversationFile and answerFile', () => {
  const messages: Message[] = [
    { role: 'user', content: 'What is 2 + 2?' },
    { role: 'assistant', content: 'It is **4**.', tool_calls: [{ function: { name: 'calc', arguments: { a: 2 } } }] },
    { role: 'tool', content: 'RAW TOOL OUTPUT' },
  ];

  it('makes the whole conversation the document shareDocument writes, named and typed by format', () => {
    for (const format of ['html', 'markdown'] as const) {
      const file = conversationFile(messages, { title: 'Sums', model: 'small' }, format, DATE);
      expect(file).toEqual({
        name: shareFileName(format, DATE),
        mime: SHARE_MIME[format],
        text: shareDocument(messages, { format, title: 'Sums', model: 'small', date: DATE }),
      });
    }
  });

  it('titles an untitled conversation and an untitled answer', () => {
    expect(conversationFile(messages, { title: null }, 'html', DATE).text).toContain('<h1>quail conversation</h1>');
    expect(answerFile('Hi.', {}, 'html', DATE).text).toContain('<h1>quail answer</h1>');
  });

  it('makes one answer a page of that answer only: no question, tool call, tool output or thinking', () => {
    const file = answerFile('<think>secret</think>It is **4**.', { title: 'Sums', model: 'small' }, 'html', DATE);
    expect(file.name).toBe(shareFileName('html', DATE));
    expect(file.mime).toBe('text/html');
    const page = body(file.text);
    expect(page).toContain('<p>It is <strong>4</strong>.</p>');
    expect(page).toContain('<h1>Sums</h1>');
    expect(page).not.toContain('secret');
    expect(page).not.toContain('class="you"');
    expect(page).not.toContain('class="tool"');
  });

  it('makes one answer as Markdown the same document, under the same heading', () => {
    const file = answerFile('It is **4**.', { title: 'Sums' }, 'markdown', DATE);
    expect(file.name).toMatch(/\.md$/);
    expect(file.text).toBe(
      shareDocument([{ role: 'assistant', content: 'It is **4**.' }], {
        format: 'markdown',
        title: 'Sums',
        date: DATE,
      }),
    );
  });
});
