import { Marked, type Token, type Tokens } from 'marked';
import { type CSSProperties, Fragment, type ReactNode, useState } from 'react';
import { citationPieces, citationTitle, findCitations, type Source } from '../../src/interaction/citations';
import { isMathToken, MATH_SYNTAX, type MathToken } from '../../src/util/mathsyntax';
import { decodeEntities, isLineBreak } from '../../src/util/mdtext';
import { type Cut, recentCuts, splitAtCuts } from './arrive';
import { MathView, mathLength } from './math';
import { CodeBlock, codeBlockText } from './views/CodeBlock';

/** The client's marked, reading LaTeX math as the terminal does (src/util/mathsyntax.ts). */
const LEXER = new Marked({ gfm: true }, MATH_SYNTAX);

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
 * Where drawing an answer has got to: the rendered length so far (what the page's textContent would read up to here)
 * and, while the answer streams live, its recent cuts. Each text leaf is counted as it is drawn, in document order.
 */
interface Draw {
  offset: number;
  cuts?: readonly Cut[];
  now: number;
  /** The sources the answer's `[n]` link to (sourcesForAnswer); none outside an answer. */
  sources?: readonly Source[];
  /** Drawing a link's text: a citation inside it stays text, since a link can't hold another. */
  inLink?: boolean;
}

/**
 * Markdown from the model or a tool, drawn as React elements from marked's tokens. React escapes every string it
 * renders and nothing here sets HTML, so raw HTML in the text (a script, an onerror attribute) shows as the text it
 * is, but for a bare <br>, which breaks the line. Images are shown as their alt text: a picture URL from a model could
 * track the reader.
 *
 * `cuts` (a streaming answer the page watches live, see useArrivals) splits each text leaf where it grew: the new part
 * is a `<span class="arrive">` that fades in from its age, and a code block that starts after a cut rises into place.
 * Splitting only wraps text in spans, so the text is the same with cuts or without, and the one parse stays one.
 * Math (`$…$`, `\(…\)`, `$$…$$`, `\[…\]`) is typeset by KaTeX and appears whole; it is never split.
 *
 * `sources` (an answer's, from the search before it) turns its citations, `[1]` or `[1, 3]`, into links to them: in
 * prose only, never in code, math or another link's text. Each number is its own link and the brackets stay text, so
 * the answer reads as the model wrote it and its rendered length is the same with links as without.
 */
export function Markdown({
  text,
  cuts,
  sources,
}: {
  text: string;
  cuts?: readonly Cut[];
  sources?: readonly Source[];
}): ReactNode {
  const draw: Draw = { offset: 0, cuts, now: Date.now(), sources };
  return <div className="md">{blocks(LEXER.lexer(text), draw)}</div>;
}

export function renderMarkdown(text: string): ReactNode {
  return <Markdown text={text} />;
}

/**
 * One run of text, counted into the rendered length. Without cuts, or with none in it, it is the string itself;
 * otherwise its pieces, each new one in an Arrive.
 */
function leaf(text: string, d: Draw, key?: number): ReactNode {
  const start = d.offset;
  d.offset += text.length;
  if (!d.cuts?.length) return text;
  const pieces = splitAtCuts(text, start, d.cuts, d.now);
  if (pieces.length === 1 && pieces[0].age === undefined) return text;
  let from = start;
  const drawn = pieces.map((p) => {
    const at = from;
    from += p.text.length;
    return p.age === undefined ? (
      p.text
    ) : (
      <Arrive key={at} age={p.age}>
        {p.text}
      </Arrive>
    );
  });
  return <Fragment key={key}>{drawn}</Fragment>;
}

/**
 * A run of prose: a leaf, its entities as the characters they stand for, with its citations drawn as links when the
 * answer has sources. Every piece is still counted through leaf, in order, so the offsets the cuts are measured
 * against don't move.
 */
function prose(source: string, d: Draw, key?: number): ReactNode {
  const text = decodeEntities(source);
  const sources = d.inLink ? undefined : d.sources;
  if (!sources?.length) return leaf(text, d, key);
  const segments = findCitations(text, sources.length);
  if (!segments.some((s) => s.kind === 'cite')) return leaf(text, d, key);
  return (
    <Fragment key={key}>
      {segments.map((s, i) => (s.kind === 'cite' ? citation(s.raw, sources, d, i) : leaf(s.text, d, i)))}
    </Fragment>
  );
}

/**
 * One citation group as written, each number a link to its source, opening as the answer's other links do. A number
 * whose address safeHref refuses stays text.
 */
function citation(raw: string, sources: readonly Source[], d: Draw, key: number): ReactNode {
  const pieces = citationPieces(raw).map((piece, i) => {
    const source = piece.n ? sources[piece.n - 1] : undefined;
    const href = source ? safeHref(source.url) : undefined;
    const text = leaf(piece.text, d, i);
    if (!source || !href) return <Fragment key={i}>{text}</Fragment>;
    return (
      <a key={i} className="cite" href={href} target="_blank" rel="noreferrer noopener" title={citationTitle(source)}>
        {text}
      </a>
    );
  });
  return <Fragment key={key}>{pieces}</Fragment>;
}

/**
 * A piece of an answer still fading in. Its age is the `--arrive-age` custom property, set through React's style (the
 * CSSOM, so the page's `style-src 'self'` allows it), which the stylesheet's negative animation-delay reads: a piece
 * drawn again after a re-parse goes on fading from where it was instead of starting over. The age is taken once, when
 * the piece mounts, because a running animation whose delay changes is re-timed from its start and would jump ahead.
 */
function Arrive({ age, children }: { age: number; children: string }): ReactNode {
  const [mountedAt] = useState(age);
  return (
    <span className="arrive" style={{ '--arrive-age': `-${Math.round(mountedAt)}ms` } as CSSProperties}>
      {children}
    </span>
  );
}

function blocks(tokens: Token[], d: Draw): ReactNode[] {
  return tokens.map((t, i) => block(t, i, d));
}

function block(t: Token, key: number, d: Draw): ReactNode {
  if (isMathToken(t)) return math(t, key, d);
  switch (t.type) {
    case 'heading': {
      const Tag = `h${Math.min(Math.max(t.depth, 1), 6)}` as 'h1';
      return <Tag key={key}>{inline(t.tokens, d)}</Tag>;
    }
    case 'paragraph':
      return <p key={key}>{inline(t.tokens, d)}</p>;
    case 'code':
      return code(t as Tokens.Code, key, d);
    case 'blockquote':
      return <blockquote key={key}>{blocks(t.tokens ?? [], d)}</blockquote>;
    case 'list':
      return list(t as Tokens.List, key, d);
    case 'table':
      return table(t as Tokens.Table, key, d);
    case 'hr':
      return <hr key={key} />;
    case 'space':
    // A link definition (`[d]: https://…`): marked has already put its address on the links that use it.
    case 'def':
      return null;
    case 'html':
      return <p key={key}>{isLineBreak(t.text) ? <br /> : leaf(t.text, d)}</p>;
    case 'text':
      return <p key={key}>{'tokens' in t && t.tokens ? inline(t.tokens, d) : prose(t.text, d)}</p>;
    default:
      return 'raw' in t ? <p key={key}>{leaf(String(t.raw), d)}</p> : null;
  }
}

/**
 * A fenced code block, counted whole into the rendered length (its code stays one text node, which its colours need,
 * so it is never split). It rises into place when it starts after a recent cut: it arrived with the text streaming in.
 */
function code(t: Tokens.Code, key: number, d: Draw): ReactNode {
  const lang = t.lang || undefined;
  const start = d.offset;
  d.offset += codeBlockText(t.text, lang).length;
  const rise = recentCuts(d.cuts ?? [], d.now).some((c) => c.at <= start);
  return <CodeBlock key={key} text={t.text} lang={lang} rise={rise} />;
}

/**
 * A piece of math, counted into the rendered length as one piece (see mathLength) and typeset whole: it appears when it
 * is complete rather than fading in a character at a time, since an unclosed delimiter is still text.
 */
function math(t: MathToken, key: number, d: Draw): ReactNode {
  d.offset += mathLength(t.text, t.display);
  return <MathView key={key} tex={t.text} display={t.display} block={t.type === 'mathBlock'} />;
}

function list(t: Tokens.List, key: number, d: Draw): ReactNode {
  const items = t.items.map((item, i) => (
    // A tight list's items are bare text tokens: draw them inline so each item is one line, not a paragraph.
    // A task item's checkbox token is drawn inline too, so the box and its words share a line.
    <li key={i} className={item.task ? 'task' : undefined}>
      {item.tokens.map((c, j) => (c.type === 'text' || c.type === 'checkbox' ? inlineText(c, j, d) : block(c, j, d)))}
    </li>
  ));
  return t.ordered ? (
    <ol key={key} start={t.start === '' || t.start === 1 ? undefined : Number(t.start)}>
      {items}
    </ol>
  ) : (
    <ul key={key}>{items}</ul>
  );
}

/** How a table's column stands, for the stylesheet: right or centred when its rule says so (`---:`, `:---:`). */
const columnAlign = (t: Tokens.Table, column: number) =>
  t.align[column] === 'right' || t.align[column] === 'center' ? t.align[column] : undefined;

function table(t: Tokens.Table, key: number, d: Draw): ReactNode {
  return (
    <div key={key} className="table-scroll">
      <table>
        <thead>
          <tr>
            {t.header.map((cell, i) => (
              <th key={i} data-align={columnAlign(t, i)}>
                {inline(cell.tokens, d)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {t.rows.map((row, r) => (
            <tr key={r}>
              {row.map((cell, c) => (
                <td key={c} data-align={columnAlign(t, c)}>
                  {inline(cell.tokens, d)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function inlineText(t: Token, key: number, d: Draw): ReactNode {
  if (t.type === 'checkbox') return span(t, key, d);
  return <Fragment key={key}>{'tokens' in t && t.tokens ? inline(t.tokens, d) : prose(t.raw, d)}</Fragment>;
}

function inline(tokens: Token[] | undefined, d: Draw): ReactNode[] {
  return (tokens ?? []).map((t, i) => span(t, i, d));
}

function span(t: Token, key: number, d: Draw): ReactNode {
  if (isMathToken(t)) return math(t, key, d);
  switch (t.type) {
    case 'text':
      return 'tokens' in t && t.tokens ? <Fragment key={key}>{inline(t.tokens, d)}</Fragment> : prose(t.text, d, key);
    case 'escape':
      return leaf(t.text, d, key);
    case 'strong':
      return <strong key={key}>{inline(t.tokens, d)}</strong>;
    case 'em':
      return <em key={key}>{inline(t.tokens, d)}</em>;
    case 'del':
      return <del key={key}>{inline(t.tokens, d)}</del>;
    case 'codespan':
      return <code key={key}>{leaf(t.text, d)}</code>;
    case 'br':
      return <br key={key} />;
    case 'link': {
      const href = safeHref(decodeEntities(t.href));
      const outer = d.inLink;
      d.inLink = true;
      const label = inline(t.tokens, d);
      d.inLink = outer;
      return href ? (
        <a key={key} href={href} target="_blank" rel="noreferrer noopener">
          {label}
        </a>
      ) : (
        <span key={key}>{label}</span>
      );
    }
    case 'image':
      return <span key={key}>{leaf(decodeEntities(t.text || t.href), d)}</span>;
    case 'html':
      return isLineBreak(t.text) ? <br key={key} /> : leaf(t.text, d, key);
    case 'checkbox':
      // A task-list marker: a box that shows the state and cannot be changed, since the answer is not a form.
      return (
        <input
          key={key}
          type="checkbox"
          checked={!!(t as Tokens.Checkbox).checked}
          disabled
          readOnly
          aria-label={(t as Tokens.Checkbox).checked ? 'Done' : 'Not done'}
        />
      );
    default:
      return 'raw' in t ? leaf(String(t.raw), d, key) : null;
  }
}
