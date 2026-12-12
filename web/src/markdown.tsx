import { lexer, type Token, type Tokens } from 'marked';
import { Fragment, type ReactNode } from 'react';

/**
 * The link targets a page that can run commands may open: http, https and mailto. Everything else (javascript:,
 * data:, file:, protocol-relative //host) is dropped, and the link text stays as plain text.
 */
export function safeHref(href: string): string | undefined {
  const trimmed = href.trim();
  if (/^mailto:/i.test(trimmed)) return trimmed;
  try {
    const url = new URL(trimmed);
    if ((url.protocol === 'http:' || url.protocol === 'https:') && /^https?:\/\//i.test(trimmed)) return url.href;
  } catch {}
  return undefined;
}

/**
 * Markdown from the model or a tool, drawn as React elements from marked's tokens. React escapes every string it
 * renders and nothing here sets HTML, so raw HTML in the text (a script, an onerror attribute) shows as the text it
 * is. Images are shown as their alt text: a picture URL from a model could track the reader.
 */
export function Markdown({ text }: { text: string }): ReactNode {
  return <div className="md">{blocks(lexer(text))}</div>;
}

export function renderMarkdown(text: string): ReactNode {
  return <Markdown text={text} />;
}

function blocks(tokens: Token[]): ReactNode[] {
  return tokens.map((t, i) => block(t, i));
}

function block(t: Token, key: number): ReactNode {
  switch (t.type) {
    case 'heading': {
      const Tag = `h${Math.min(Math.max(t.depth, 1), 6)}` as 'h1';
      return <Tag key={key}>{inline(t.tokens)}</Tag>;
    }
    case 'paragraph':
      return <p key={key}>{inline(t.tokens)}</p>;
    case 'code':
      return (
        <pre key={key} className="code">
          <code data-lang={t.lang || undefined}>{t.text}</code>
        </pre>
      );
    case 'blockquote':
      return <blockquote key={key}>{blocks(t.tokens ?? [])}</blockquote>;
    case 'list':
      return list(t as Tokens.List, key);
    case 'table':
      return table(t as Tokens.Table, key);
    case 'hr':
      return <hr key={key} />;
    case 'space':
      return null;
    case 'html':
      return <p key={key}>{t.text}</p>;
    case 'text':
      return <p key={key}>{'tokens' in t && t.tokens ? inline(t.tokens) : t.text}</p>;
    default:
      return 'raw' in t ? <p key={key}>{String(t.raw)}</p> : null;
  }
}

function list(t: Tokens.List, key: number): ReactNode {
  const items = t.items.map((item, i) => (
    // A tight list's items are bare text tokens: draw them inline so each item is one line, not a paragraph.
    <li key={i}>{item.tokens.map((c, j) => (c.type === 'text' ? inlineText(c, j) : block(c, j)))}</li>
  ));
  return t.ordered ? (
    <ol key={key} start={t.start === '' || t.start === 1 ? undefined : Number(t.start)}>
      {items}
    </ol>
  ) : (
    <ul key={key}>{items}</ul>
  );
}

function table(t: Tokens.Table, key: number): ReactNode {
  return (
    <div key={key} className="table-scroll">
      <table>
        <thead>
          <tr>
            {t.header.map((cell, i) => (
              <th key={i}>{inline(cell.tokens)}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {t.rows.map((row, r) => (
            <tr key={r}>
              {row.map((cell, c) => (
                <td key={c}>{inline(cell.tokens)}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function inlineText(t: Token, key: number): ReactNode {
  return <Fragment key={key}>{'tokens' in t && t.tokens ? inline(t.tokens) : t.raw}</Fragment>;
}

function inline(tokens: Token[] | undefined): ReactNode[] {
  return (tokens ?? []).map((t, i) => span(t, i));
}

function span(t: Token, key: number): ReactNode {
  switch (t.type) {
    case 'text':
      return 'tokens' in t && t.tokens ? <Fragment key={key}>{inline(t.tokens)}</Fragment> : t.text;
    case 'escape':
      return t.text;
    case 'strong':
      return <strong key={key}>{inline(t.tokens)}</strong>;
    case 'em':
      return <em key={key}>{inline(t.tokens)}</em>;
    case 'del':
      return <del key={key}>{inline(t.tokens)}</del>;
    case 'codespan':
      return <code key={key}>{decodeEntities(t.text)}</code>;
    case 'br':
      return <br key={key} />;
    case 'link': {
      const href = safeHref(t.href);
      const label = inline(t.tokens);
      return href ? (
        <a key={key} href={href} target="_blank" rel="noreferrer noopener">
          {label}
        </a>
      ) : (
        <span key={key}>{label}</span>
      );
    }
    case 'image':
      return <span key={key}>{t.text || t.href}</span>;
    case 'html':
      return t.text;
    default:
      return 'raw' in t ? String(t.raw) : null;
  }
}

/** marked escapes `<`, `>` and `&` in code spans for HTML output; React escapes again, so undo marked's. */
function decodeEntities(text: string): string {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');
}
