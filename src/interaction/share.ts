/**
 * A conversation, or one message of it, as a document to send to someone: Markdown, or one self-contained HTML page.
 * Pure, and free of Node imports, so the terminal (`/export`, `/copy html`), the session hub and the browser client
 * all build the same file.
 *
 * The HTML is opened by other people, so it fails closed. Every piece of message text is escaped, raw HTML in a
 * message stays text, a link keeps its href only when it is http, https or mailto, an image is its alt text unless
 * the message already holds the bytes as a data: URL, and the page carries a Content-Security-Policy that allows
 * nothing but its own inline stylesheet and data: images. It has no script and asks the network for nothing.
 */
import { Marked, type Token, type Tokens } from 'marked';
import type { Message } from 'ollama';
import { isHarnessMessage } from '../agent/kind';
import { codeSpan, decodeEntities, isLineBreak, keepUnusedDefinitions } from '../util/mdtext';
import { answerText, displayText, withoutReversal, writtenOut } from '../util/text';
import { harnessNoteLine, replyShown, stripContext } from './strip';

/** What a shared document is written as: one self-contained web page, or the Markdown `/export` writes. */
export type ShareFormat = 'html' | 'markdown';

/** What shareDocument needs besides the messages: the format, and what goes in the document's heading. */
export interface ShareOptions {
  format: ShareFormat;
  title: string;
  /** The model that answered, shown beside the date when given. */
  model?: string;
  /** When the document was made; now, unless a caller (or a test) says otherwise. */
  date?: Date;
}

/** The MIME type a client saves or shares each format as. */
export const SHARE_MIME: Record<ShareFormat, string> = { html: 'text/html', markdown: 'text/markdown' };

/** The file extension of each format, with its dot. */
export const SHARE_EXTENSION: Record<ShareFormat, string> = { html: '.html', markdown: '.md' };

/** The name a shared file gets when the owner gives none: `quail-2026-12-13-09-30.html`. */
export function shareFileName(format: ShareFormat, date = new Date()): string {
  return `quail-${date.toISOString().slice(0, 16).replace(/[:T]/g, '-')}${SHARE_EXTENSION[format]}`;
}

/** A document ready to save, copy or hand to the system's share sheet: its file name, its type and its text. */
export interface SharedFile {
  name: string;
  mime: string;
  text: string;
}

/** What a shared file says about where it came from: the conversation's title, when it has one, and its model. */
export interface ShareSource {
  title?: string | null;
  model?: string;
}

/**
 * The whole conversation as the file `/export` writes. The terminal's command and the engine's `session.share` (the
 * page's Share menu) both call this, so every surface hands over the same document.
 */
export function conversationFile(
  messages: readonly Message[],
  source: ShareSource,
  format: ShareFormat,
  date = new Date(),
): SharedFile {
  const title = source.title || 'quail conversation';
  return sharedFile(shareDocument(messages, { format, title, model: source.model, date }), format, date);
}

/**
 * One answer as the document `/copy html` copies: only the answer's words, with no question, tool call or thinking.
 * The page's Share menu on a message calls this with the Markdown it shows, so what is sent is what was on screen.
 */
export function answerFile(answer: string, source: ShareSource, format: ShareFormat, date = new Date()): SharedFile {
  const title = source.title || 'quail answer';
  const text = shareDocument([{ role: 'assistant', content: answer }], { format, title, model: source.model, date });
  return sharedFile(text, format, date);
}

function sharedFile(text: string, format: ShareFormat, date: Date): SharedFile {
  return { name: shareFileName(format, date), mime: SHARE_MIME[format], text };
}

/**
 * Render messages as a document to share. A caller with a whole conversation names its calls first (namedAsRan), which
 * needs quail's tools and so can't be done here. Tool calls are one line each and tool output is left out, as is the
 * model's thinking and the context quail adds to a message.
 */
export function shareDocument(messages: readonly Message[], options: ShareOptions): string {
  const date = options.date ?? new Date();
  return options.format === 'html'
    ? htmlDocument(messages, options.title, date, options.model)
    : markdownDocument(messages, options.title, date, options.model);
}

/** A tool's name for a Markdown code span: the model can call any, so on one line and with nothing that ends the span. */
const nameInCode = (name: string): string => displayText(name).replaceAll('`', "'");

/** A tool call's arguments as JSON, what can't be seen in them as the escape JSON has for it. */
const argumentsAsJson = (args: unknown): string => writtenOut(JSON.stringify(args) ?? '', { prose: true });

function markdownDocument(messages: readonly Message[], title: string, date: Date, model?: string): string {
  const lines = [`# ${title}`, '', `_${[date.toLocaleString(), model].filter(Boolean).join(' · ')}_`, ''];
  for (const m of messages) {
    if (isHarnessMessage(m)) lines.push(`> ⚙ ${harnessNoteLine(m.content)}`, '');
    else if (m.role === 'user') lines.push('## You', '', stripContext(m.content), '');
    else if (m.role === 'assistant') {
      const { text: answer, stopped } = answerShown(m.content);
      if (answer.trim()) lines.push('## quail', '', answer, '');
      for (const c of m.tool_calls ?? [])
        lines.push(`> 🔧 \`${nameInCode(c.function.name)}\` ${codeSpan(argumentsAsJson(c.function.arguments))}`, '');
      if (stopped) lines.push(`_${stopped}_`, '');
    }
  }
  return lines.join('\n');
}

/** Escape text for HTML content and for a double-quoted attribute. */
export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** The longest a tool call's arguments run in the shared page; a write_file call carries a whole file. */
const TOOL_ARGS_MAX = 120;

/** A tool call's arguments on one short line. */
function toolArguments(args: unknown): string {
  const text = argumentsAsJson(args).replace(/\s+/g, ' ');
  return text.length > TOOL_ARGS_MAX ? `${text.slice(0, TOOL_ARGS_MAX)}…` : text;
}

/**
 * An answer without the reasoning a model wrote in front of it between think tags. Only a closed block at the very
 * start goes: an answer that mentions `<think>` further in (in a code span, a fence, or a sentence) is about the tag,
 * and cutting from there would lose the owner's text.
 */
function withoutLeadingThinking(content: string): string {
  return content.replace(/^\s*<think>[\s\S]*?<\/think>\s*/, '');
}

/** An answer as a shared page shows it: without that reasoning, and without quail's own note when it was cut off. */
const answerShown = (content: string) => replyShown(withoutLeadingThinking(content));

function messageHtml(m: Message): string[] {
  if (isHarnessMessage(m)) return [`<p class="note">⚙ ${escapeHtml(harnessNoteLine(m.content))}</p>`];
  if (m.role === 'user') {
    const typed = stripContext(m.content);
    if (!typed.trim()) return [];
    return [`<section class="you">`, `<h2>You</h2>`, `<div class="typed">${escapeHtml(typed)}</div>`, `</section>`];
  }
  if (m.role !== 'assistant') return [];
  const out: string[] = [];
  const { text: answer, stopped } = answerShown(m.content);
  if (answer.trim()) out.push(`<section class="quail">`, `<h2>quail</h2>`, markdownToHtml(answer), `</section>`);
  for (const c of m.tool_calls ?? [])
    out.push(
      `<p class="tool">🔧 <code>${escapeHtml(withoutReversal(c.function.name))}</code> ${escapeHtml(toolArguments(c.function.arguments))}</p>`,
    );
  if (stopped) out.push(`<p class="note">${stopped}</p>`);
  return out;
}

function htmlDocument(messages: readonly Message[], title: string, date: Date, model?: string): string {
  const day = date.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
  const meta = [day, model, 'Shared from quail'].filter((part): part is string => !!part).map(escapeHtml);
  return [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'">`,
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<meta name="color-scheme" content="light dark">',
    '<meta name="referrer" content="no-referrer">',
    `<title>${escapeHtml(title)}</title>`,
    `<style>${STYLE}</style>`,
    '</head>',
    '<body>',
    '<main>',
    '<header>',
    `<h1>${escapeHtml(title)}</h1>`,
    `<p class="meta">${meta.join(' · ')}</p>`,
    '</header>',
    ...messages.flatMap(messageHtml),
    '</main>',
    '</body>',
    '</html>',
    '',
  ].join('\n');
}

/**
 * The page's one stylesheet. It is fixed text: nothing from a message is ever put in it. System fonts only, and no
 * `url()` or `@import`, so the page loads nothing.
 */
const STYLE = [
  ':root { --bg: #fbfaf7; --fg: #1f1d1a; --dim: #6b665e; --line: #dedad2; --panel: #f1eee8; --link: #1d5fa8; }',
  '@media (prefers-color-scheme: dark) {',
  '  :root { --bg: #171614; --fg: #e9e6df; --dim: #a09a8f; --line: #36332e; --panel: #22201d; --link: #8ab8ee; }',
  '}',
  '* { box-sizing: border-box; }',
  'body { margin: 0; background: var(--bg); color: var(--fg);',
  '  font: 16px/1.55 system-ui, -apple-system, "Segoe UI", sans-serif; }',
  'main { max-width: 46rem; margin: 0 auto; padding: 2rem 1.25rem 4rem; }',
  'header { border-bottom: 1px solid var(--line); margin-bottom: 1.5rem; }',
  'h1 { font-size: 1.6rem; margin: 0 0 0.25rem; }',
  '.meta { color: var(--dim); font-size: 0.875rem; margin: 0 0 1rem; }',
  'section { margin: 0 0 1.5rem; }',
  // The first h2 directly in a section is its label (You, quail). Any other h2 is a heading the answer wrote: one
  // after the label, or the first thing in a quote or a list item.
  'section > h2:first-child { font-size: 0.8rem; letter-spacing: 0.06em; text-transform: uppercase;',
  '  color: var(--dim); margin: 0 0 0.4rem; }',
  'section h1, section > h2:not(:first-child), section :not(section) > h2, section h3, section h4, section h5,',
  '  section h6 { margin: 1.2em 0 0.4em; }',
  '.you { background: var(--panel); border-radius: 8px; padding: 0.75rem 1rem; }',
  '.typed { white-space: pre-wrap; overflow-wrap: anywhere; }',
  '.note, .tool { color: var(--dim); font-size: 0.875rem; margin: 0 0 0.75rem; overflow-wrap: anywhere; }',
  'p, ul, ol, blockquote, pre, table { margin: 0 0 0.9em; }',
  'a { color: var(--link); overflow-wrap: anywhere; }',
  'code { font: 0.875em ui-monospace, "SF Mono", Menlo, Consolas, monospace; background: var(--panel);',
  '  border-radius: 4px; padding: 0.1em 0.3em; }',
  'pre { background: var(--panel); border: 1px solid var(--line); border-radius: 8px; padding: 0.75rem 1rem;',
  '  overflow-x: auto; }',
  'pre code { background: none; padding: 0; }',
  'blockquote { border-left: 3px solid var(--line); margin-left: 0; padding-left: 1rem; color: var(--dim); }',
  'table { border-collapse: collapse; display: block; overflow-x: auto; }',
  'th, td { border: 1px solid var(--line); padding: 0.3rem 0.6rem; text-align: left; }',
  'th.right, td.right { text-align: right; }',
  'th.center, td.center { text-align: center; }',
  'hr { border: 0; border-top: 1px solid var(--line); margin: 1.5rem 0; }',
  'img { max-width: 100%; }',
  '@media print { .you, pre, code { background: none; } }',
].join('\n');

/**
 * Render a Markdown answer as HTML that is safe to hand to someone else. marked only splits the text into tokens;
 * every tag here is written by this module and every piece of text goes through escapeHtml. A token this doesn't
 * know, raw HTML included, comes out as its escaped source.
 */
export function markdownToHtml(markdown: string): string {
  return answerText(blocksHtml(keepUnusedDefinitions(LEXER.lexer(markdown), LEXER)));
}

/** Its own marked instance, so an extension the terminal renderer registers on the shared one can't change this. */
const LEXER = new Marked();

function blocksHtml(tokens: Token[]): string {
  return tokens.map(blockHtml).filter(Boolean).join('\n');
}

function blockHtml(token: Token): string {
  switch (token.type) {
    case 'space':
      return '';
    case 'heading': {
      const level = Math.min(6, Math.max(1, Number((token as Tokens.Heading).depth) || 1));
      return `<h${level}>${inlinesHtml(token.tokens)}</h${level}>`;
    }
    case 'paragraph':
      return `<p>${inlinesHtml(token.tokens)}</p>`;
    case 'code':
      return `<pre><code${languageClass((token as Tokens.Code).lang)}>${escapeHtml((token as Tokens.Code).text)}</code></pre>`;
    case 'blockquote':
      return `<blockquote>\n${blocksHtml(token.tokens ?? [])}\n</blockquote>`;
    case 'list':
      return listHtml(token as Tokens.List);
    case 'table':
      return tableHtml(token as Tokens.Table);
    case 'hr':
      return '<hr>';
    case 'def':
      // A link reference definition (`[d]: https://…`): marked has already put its address on the links that use it.
      return '';
    default:
      return `<p>${inlineHtml(token)}</p>`;
  }
}

/** A fence's language as a class, when it is a plain word; anything else is dropped. */
function languageClass(lang: string | undefined): string {
  const word = (lang ?? '').trim().split(/\s+/)[0];
  return /^[A-Za-z0-9_+#.-]{1,32}$/.test(word) ? ` class="language-${word}"` : '';
}

function listHtml(list: Tokens.List): string {
  const tag = list.ordered ? 'ol' : 'ul';
  const start = list.ordered && Number.isInteger(list.start) && list.start !== 1 ? ` start="${list.start}"` : '';
  const items = list.items.map((item) => `<li>${item.tokens.map(itemPartHtml).join('')}</li>`);
  return `<${tag}${start}>\n${items.join('\n')}\n</${tag}>`;
}

/** One piece of a list item: its text runs inline, and a nested list or a paragraph is a block inside it. */
function itemPartHtml(token: Token): string {
  return token.type === 'text' || token.type === 'checkbox' ? inlineHtml(token) : blockHtml(token);
}

function tableHtml(table: Tokens.Table): string {
  const cell = (tag: 'th' | 'td', c: Tokens.TableCell) => {
    const align = c.align === 'right' || c.align === 'center' ? ` class="${c.align}"` : '';
    return `<${tag}${align}>${inlinesHtml(c.tokens)}</${tag}>`;
  };
  return [
    '<table>',
    `<thead><tr>${table.header.map((c) => cell('th', c)).join('')}</tr></thead>`,
    '<tbody>',
    ...table.rows.map((row) => `<tr>${row.map((c) => cell('td', c)).join('')}</tr>`),
    '</tbody>',
    '</table>',
  ].join('\n');
}

function inlinesHtml(tokens: Token[] | undefined): string {
  return (tokens ?? []).map(inlineHtml).join('');
}

function inlineHtml(token: Token): string {
  switch (token.type) {
    case 'text':
      return token.tokens ? inlinesHtml(token.tokens) : proseHtml(token.text);
    case 'escape':
      return escapeHtml(token.text);
    case 'strong':
      return `<strong>${inlinesHtml(token.tokens)}</strong>`;
    case 'em':
      return `<em>${inlinesHtml(token.tokens)}</em>`;
    case 'del':
      return `<del>${inlinesHtml(token.tokens)}</del>`;
    case 'codespan':
      return `<code>${escapeHtml(token.text)}</code>`;
    case 'br':
      return '<br>';
    case 'checkbox':
      return (token as Tokens.Checkbox).checked ? '☑ ' : '☐ ';
    case 'link':
      return linkHtml(token as Tokens.Link);
    case 'image':
      return imageHtml(token as Tokens.Image);
    case 'html':
      return isLineBreak(token.raw) ? '<br>' : escapeHtml(token.raw.trim());
    default:
      // Anything marked adds later: shown as the text that was typed.
      return escapeHtml(token.raw.trim());
  }
}

/** A run of the message's own words: its entities as the characters they stand for, then escaped as all text is. */
function proseHtml(text: string): string {
  return escapeHtml(decodeEntities(text));
}

/**
 * An href the page may link to: an absolute http or https address, or a mailto. Nothing relative, nothing else, and
 * none with control or format characters (U+202E reverses how the address reads, so `gpj.exe` looks like an image).
 */
const SAFE_HREF = /^(https?:\/\/|mailto:)[^\s\p{Cc}\p{Cf}]+$/iu;

function linkHtml(link: Tokens.Link): string {
  const href = decodeEntities(link.href).trim();
  // The words of a link are often its address, so they read in the order written, as the terminal and the page do.
  if (!SAFE_HREF.test(href)) return withoutReversal(escapeHtml(link.raw));
  const title = link.title ? ` title="${proseHtml(link.title)}"` : '';
  return withoutReversal(
    `<a href="${escapeHtml(href)}"${title} rel="noopener noreferrer">${inlinesHtml(link.tokens)}</a>`,
  );
}

/** An image whose bytes are in the message itself. SVG is left out: it is a document, not just pixels. */
const INLINE_IMAGE = /^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/]+=*$/;

function imageHtml(image: Tokens.Image): string {
  if (INLINE_IMAGE.test(image.href)) return `<img src="${image.href}" alt="${proseHtml(image.text)}">`;
  return image.text.trim() ? `[image: ${proseHtml(image.text)}]` : '[image]';
}
