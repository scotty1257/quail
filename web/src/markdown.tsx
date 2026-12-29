import { Marked, type Token, type Tokens } from 'marked';
import { type CSSProperties, Fragment, type ReactNode, useRef, useState } from 'react';
import { citationPieces, citationTitle, findCitations, type Source } from '../../src/interaction/citations';
import { flowchartSource } from '../../src/util/flowchart';
import { latexToUnicode } from '../../src/util/latex';
import { isMathToken, MATH_SYNTAX, type MathToken } from '../../src/util/mathsyntax';
import { decodeEntities, isLineBreak, keepUnusedDefinitions, planText, showWholePlan } from '../../src/util/mdtext';
import { answerText, plainBreaks, withoutReversal } from '../../src/util/text';
import { type Cut, recentCuts, splitAtCuts } from './arrive';
import { type Lexed, lexStream } from './lexstream';
import { MathView, mathLength } from './math';
import { CodeBlock, codeBlockText } from './views/CodeBlock';
import { CopyTable } from './views/CopyTable';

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
  /** Drawing what a list, a quote or a table holds, which stands on the side that block does (blockDir). */
  inBlock?: boolean;
  /** The block a streaming answer ends in: a table there is still coming in, so it has no copy to give yet. */
  growing?: Token;
  /** A plan to approve: a flowchart shows as its source, since a drawing leaves out what is in its comments. */
  plan?: boolean;
  /** Drawing a table's cell: its words so far, for Copy table. */
  cell?: string[];
  /** The math drawn so far in this outermost block, whose rendered length can still change (see mathLength). */
  math?: MathToken[];
}

/** An outermost block as drawn with nothing in it fading in: its element, and what its rendered length is made of. */
interface DrawnBlock {
  node: ReactNode;
  /** The rendered length of all but its math. */
  words: number;
  math: readonly MathToken[];
}

/** What a streaming answer keeps between two draws, so that each one costs what is new and not the whole answer. */
interface Kept {
  lexed: Lexed;
  /** The blocks drawn, by their tokens: a settled block has the same token each time (lexStream). */
  drawn: WeakMap<Token, DrawnBlock>;
  sources?: readonly Source[];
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
 * An answer that streams passes `cuts` even when there are none (an empty list): that is what tells a table at its end,
 * still coming in, from a whole one, which can be copied.
 *
 * `sources` (an answer's, from the search before it) turns its citations, `[1]` or `[1, 3]`, into links to them: in
 * prose only, never in code, math or another link's text. Each number is its own link and the brackets stay text, so
 * the answer reads as the model wrote it and its rendered length is the same with links as without.
 *
 * `plan`: the text is a plan to approve, so what can't be seen in it is written out, where an answer leaves it out.
 *
 * An answer that streams is drawn again for every few words. Its finished blocks keep the elements they were drawn
 * with, which React passes over, so a draw costs what the blocks still growing do: drawing 48 KB whole took 13 ms.
 */
export function Markdown({
  text,
  cuts,
  sources,
  plan = false,
}: {
  text: string;
  cuts?: readonly Cut[];
  sources?: readonly Source[];
  plan?: boolean;
}): ReactNode {
  const kept = useRef<Kept | undefined>(undefined);
  if (plan) {
    const tokens = LEXER.lexer(planText(text));
    showWholePlan(tokens, LEXER);
    const growing = cuts && lastBlock(tokens);
    return <div className="md">{blocks(tokens, { offset: 0, cuts, now: Date.now(), sources, growing, plan })}</div>;
  }
  const last = kept.current;
  const lexed = lexStream(LEXER, answerText(plainBreaks(text)), last?.lexed);
  if (!lexed.settles && lexed !== last?.lexed) keepUnusedDefinitions(lexed.tokens, LEXER);
  const drawn = last && last.sources === sources ? last.drawn : new WeakMap<Token, DrawnBlock>();
  // Once it has finished nothing is added to it, and its tokens would only take memory.
  kept.current = cuts && { lexed, drawn, sources };
  const draw: Draw = { offset: 0, cuts, now: Date.now(), sources, growing: cuts && lastBlock(lexed.tokens) };
  return <div className="md">{answerBlocks(lexed.tokens, draw, drawn)}</div>;
}

/**
 * An answer's outermost blocks, each as `drawn` has it when it would be drawn the same. Without cuts in it a block's
 * element doesn't depend on where the block stands, so only its length is counted. A block a recent cut reaches is
 * fading in and is drawn anew, as is the last one, which is still growing.
 */
function answerBlocks(tokens: Token[], d: Draw, drawn: WeakMap<Token, DrawnBlock>): ReactNode[] {
  const recent = recentCuts(d.cuts ?? [], d.now);
  const fades = (end: number) => recent.some((c) => c.at < end);
  const growing = d.cuts && tokens.findLast((t) => t.type !== 'space');
  return tokens.map((t, i) => {
    const start = d.offset;
    const known = t === growing ? undefined : drawn.get(t);
    if (known) {
      const end = start + known.words + mathLengths(known.math);
      if (!fades(end)) {
        d.offset = end;
        return known.node;
      }
    }
    const math: MathToken[] = [];
    d.math = math;
    const node = block(t, i, d);
    if (t !== growing && !fades(d.offset)) drawn.set(t, { node, words: d.offset - start - mathLengths(math), math });
    return node;
  });
}

const mathLengths = (math: readonly MathToken[]): number =>
  math.reduce((sum, m) => sum + mathLength(m.text, m.display), 0);

export function renderMarkdown(text: string): ReactNode {
  return <Markdown text={text} />;
}

/** The block a text ends in, inside the list or the quote it ends in. */
function lastBlock(tokens: Token[]): Token | undefined {
  const last = tokens.findLast((t) => t.type !== 'space');
  const inside: Token[] | undefined =
    last?.type === 'list' ? last.items.at(-1)?.tokens : last?.type === 'blockquote' ? last.tokens : undefined;
  return (inside && lastBlock(inside)) ?? last;
}

/**
 * One run of text, counted into the rendered length. Without cuts, or with none in it, it is the string itself;
 * otherwise its pieces, each new one in an Arrive. A link's words are often its address, so they are drawn without the
 * marks that turn the reading direction round, which could make one address read as another.
 */
function leaf(written: string, d: Draw, key?: number): ReactNode {
  const words = answerText(written);
  const text = d.inLink ? withoutReversal(words) : words;
  const start = d.offset;
  d.offset += text.length;
  d.cell?.push(text);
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

/**
 * The `dir` of a block: the browser takes its direction from its first letter, so an Arabic list has its numbers at
 * the right. Only an outermost block has one, because the browser looks past anything inside with a `dir` of its own:
 * a list whose every paragraph had one would find no letter. What is inside stands on the block's side, and still
 * reads in its own direction, by the stylesheet. Code and math are `ltr`, which also keeps them out of the search.
 */
const blockDir = (d: Draw) => (d.inBlock ? undefined : 'auto');

/** What a list, a quote or a table holds, drawn as inside it. */
function inside<T>(d: Draw, draw: () => T): T {
  const outer = d.inBlock;
  d.inBlock = true;
  const drawn = draw();
  d.inBlock = outer;
  return drawn;
}

function block(t: Token, key: number, d: Draw): ReactNode {
  if (isMathToken(t)) return math(t, key, d);
  switch (t.type) {
    case 'heading': {
      const Tag = `h${Math.min(Math.max(t.depth, 1), 6)}` as 'h1';
      return (
        <Tag key={key} dir={blockDir(d)}>
          {inline(t.tokens, d)}
        </Tag>
      );
    }
    case 'paragraph':
      return paragraph(inline(t.tokens, d), key, d);
    case 'code':
      return code(t as Tokens.Code, key, d);
    case 'blockquote':
      return (
        <blockquote key={key} dir={blockDir(d)}>
          {inside(d, () => blocks(t.tokens ?? [], d))}
        </blockquote>
      );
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
      return paragraph(isLineBreak(t.text) ? <br /> : leaf(t.text, d), key, d);
    case 'text':
      return paragraph('tokens' in t && t.tokens ? inline(t.tokens, d) : prose(t.text, d), key, d);
    default:
      return 'raw' in t ? paragraph(leaf(String(t.raw), d), key, d) : null;
  }
}

function paragraph(words: ReactNode, key: number, d: Draw): ReactNode {
  return (
    <p key={key} dir={blockDir(d)}>
      {words}
    </p>
  );
}

/**
 * A fenced code block, counted whole into the rendered length (its code stays one text node, which its colours need,
 * so it is never split). It rises into place when it starts after a recent cut: it arrived with the text streaming in.
 * A flowchart's drawing takes the place of its code, which stays in the page's text, so it counts the same.
 */
function code(t: Tokens.Code, key: number, d: Draw): ReactNode {
  const lang = t.lang || undefined;
  const start = d.offset;
  d.offset += codeBlockText(t.text, lang).length;
  const rise = recentCuts(d.cuts ?? [], d.now).some((c) => c.at <= start);
  return <CodeBlock key={key} text={t.text} lang={lang} rise={rise} chart={d.plan ? undefined : flowchartSource(t)} />;
}

/**
 * A piece of math, counted into the rendered length as one piece (see mathLength) and typeset whole: it appears when it
 * is complete rather than fading in a character at a time, since an unclosed delimiter is still text.
 */
function math(t: MathToken, key: number, d: Draw): ReactNode {
  d.offset += mathLength(t.text, t.display);
  d.math?.push(t);
  d.cell?.push(latexToUnicode(t.text));
  return <MathView key={key} tex={t.text} display={t.display} block={t.type === 'mathBlock'} />;
}

function list(t: Tokens.List, key: number, d: Draw): ReactNode {
  // A tight list's items are bare text tokens: draw them inline so each item is one line, not a paragraph.
  // A task item's checkbox token is drawn inline too, so the box and its words share a line.
  const itemPart = (c: Token, j: number) =>
    c.type === 'text' || c.type === 'checkbox' ? inlineText(c, j, d) : block(c, j, d);
  const items = inside(d, () =>
    t.items.map((item, i) => (
      <li key={i} className={item.task ? 'task' : undefined}>
        {item.tokens.map(itemPart)}
      </li>
    )),
  );
  return t.ordered ? (
    <ol key={key} dir={blockDir(d)} start={t.start === '' || t.start === 1 ? undefined : Number(t.start)}>
      {items}
    </ol>
  ) : (
    <ul key={key} dir={blockDir(d)}>
      {items}
    </ul>
  );
}

/** How a table's column stands, for the stylesheet: right or centred when its rule says so (`---:`, `:---:`). */
const columnAlign = (t: Tokens.Table, column: number) =>
  t.align[column] === 'right' || t.align[column] === 'center' ? t.align[column] : undefined;

/** A table's cell as it is drawn, and its words added to `row`. */
function tableCell(cell: Tokens.TableCell, d: Draw, row: string[]): ReactNode {
  const words: string[] = [];
  d.cell = words;
  const drawn = inline(cell.tokens, d);
  d.cell = undefined;
  row.push(words.join(''));
  return drawn;
}

/** A line break in a line, which parts the words on its two sides in a copied cell too. */
function lineBreak(d: Draw, key?: number): ReactNode {
  d.cell?.push('\n');
  return <br key={key} />;
}

/** A table, scrolling across when it is wider than the answer, and Copy table under it once it is all there. */
function table(t: Tokens.Table, key: number, d: Draw): ReactNode {
  const head: string[] = [];
  const rows: string[][] = t.rows.map(() => []);
  return (
    <div key={key} className="table-block" dir={blockDir(d)}>
      <div className="table-scroll">
        <table>
          <thead>
            <tr>
              {t.header.map((cell, i) => (
                <th key={i} data-align={columnAlign(t, i)}>
                  {tableCell(cell, d, head)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {t.rows.map((row, r) => (
              <tr key={r}>
                {row.map((cell, c) => (
                  <td key={c} data-align={columnAlign(t, c)}>
                    {tableCell(cell, d, rows[r])}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {t !== d.growing && <CopyTable words={() => ({ head, rows })} />}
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
      return (
        <code key={key} dir="ltr">
          {leaf(t.text, d)}
        </code>
      );
    case 'br':
      return lineBreak(d, key);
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
      return isLineBreak(t.text) ? lineBreak(d, key) : leaf(t.text, d, key);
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
