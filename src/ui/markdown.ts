import { createRequire } from 'node:module';
import { stripVTControlCharacters } from 'node:util';
import chalk from 'chalk';
import { Lexer, type Links, Marked, type Token, type Tokens, type TokensList } from 'marked';
import stringWidth from 'string-width';
import wrapAnsi from 'wrap-ansi';
import { citationPieces, findCitations, type Source } from '../interaction/citations';
import { linksEnabled, quietWebLink } from '../links';
import { flowchartSource } from '../util/flowchart';
import { latexToUnicode } from '../util/latex';
import { isMathToken, MATH_SYNTAX } from '../util/mathsyntax';
import {
  decodeEntities,
  introducesDefinitions,
  isLineBreak,
  isReference,
  keepUnusedDefinitions,
  labelOf,
  listedDefinitions,
  planText,
  showWholePlan,
} from '../util/mdtext';
import { displaySafe, plainBreaks, withoutReversal } from '../util/text';
import { drawFlowchart, flowchartsLoaded, loadFlowcharts } from './flowchart';
import { gradient } from './gradient';
import { expandTabs } from './graphemes';
import { theme } from './theme';

/** The terminal's own marked, with LaTeX math (src/util/mathsyntax.ts), so nothing else that lexes is changed. */
const LEXER = new Marked({ gfm: true }, MATH_SYNTAX);

/** `src` as tokens. `links` are definitions from an earlier part of the same text, which its words can use too. */
function lex(src: string, links: Links = {}): TokensList {
  const lexer = new Lexer(LEXER.defaults);
  Object.assign(lexer.tokens.links, links);
  return lexer.lex(src);
}

// cli-highlight registers every highlight.js language when it loads: only pay for that once a code block appears.
type Highlighter = typeof import('cli-highlight');
let highlighter: Highlighter | undefined;
const hl = () => (highlighter ??= createRequire(import.meta.url)('cli-highlight') as Highlighter);
/**
 * Highlighting is the expensive part of a live code block, so codeBlock() goes through this indirection:
 * tests replace it to count how many lines actually got coloured.
 */
export const highlightSpy: { highlight: Highlighter['highlight'] } = {
  highlight: (code, opts) => hl().highlight(code, opts),
};
const highlight: Highlighter['highlight'] = (code, opts) => highlightSpy.highlight(code, opts);
const supportsLanguage: Highlighter['supportsLanguage'] = (lang) => hl().supportsLanguage(lang);

// highlight.js itself, the copy cli-highlight loads (so the same languages are registered): only it says what
// state a piece of code ends in. `top` is the mode open at the end; the language's root mode has no parent.
interface Hljs {
  highlight(code: string, o: { language: string; ignoreIllegals: boolean }): { top?: { parent?: unknown } };
}
let hljsModule: Hljs | undefined;
const hljs = () => {
  const req = createRequire(import.meta.url);
  hljsModule ??= createRequire(req.resolve('cli-highlight'))('highlight.js') as Hljs;
  return hljsModule;
};
/** Whether highlighting `code` ends outside every string, comment and other construct. */
const endsAtRoot = (code: string, language: string) => {
  const top = hljs().highlight(code, { language, ignoreIllegals: true }).top;
  return !!top && top.parent === undefined;
};

const hex = (h: string) => chalk.hex(h);

/** Math drawn in the terminal: its Unicode approximation, in the cream bold text uses, a shade apart from the words. */
const mathStyle = (s: string) => hex(theme.cream)(s);

/** Inline math on one line: a display that breaks lines (`\\`) is joined with semicolons where it sits. */
const inlineMath = (tex: string) => mathStyle(detab(latexToUnicode(tex)).split('\n').join('; '));

/** A display block: each line on its own, indented under the paragraph before it. */
const displayMath = (tex: string) =>
  detab(latexToUnicode(tex))
    .split('\n')
    .map((line) => `    ${mathStyle(line)}`)
    .join('\n');

type Style = (s: string) => string;

/**
 * Prose in `base`, its citations' numbers drawn as OSC 8 links to their sources in the link colour. Only where the
 * terminal opens links (setLinks): elsewhere a number that goes nowhere should not look like a link, so the text is
 * left exactly as it was, with no list of addresses added.
 */
function prose(text: string, base: Style, sources: readonly Source[] | undefined): string {
  if (!sources?.length || !linksEnabled()) return base(text);
  const segments = findCitations(text, sources.length);
  if (!segments.some((s) => s.kind === 'cite')) return base(text);
  return segments.map((s) => (s.kind === 'cite' ? citation(s.raw, base, sources) : base(s.text))).join('');
}

function citation(raw: string, base: Style, sources: readonly Source[]): string {
  return citationPieces(raw)
    .map((piece) => {
      const source = piece.n ? sources[piece.n - 1] : undefined;
      return source ? quietWebLink(source.url, hex(theme.link)(piece.text)) : base(piece.text);
    })
    .join('');
}

/**
 * Inline tokens as styled text. marked decodes references as it parses and decodeEntities the rest, so each piece of
 * text is made safe here, after both and before its style (detab), whatever the source looked like. `sources` link the
 * citations in prose; a link's own text gets none, and its words and address read in the order they are written.
 */
function inline(tokens: Token[] | undefined, base: Style = (s) => s, sources?: readonly Source[]): string {
  if (!tokens) return '';
  return tokens
    .map((t) => {
      if (isMathToken(t)) return inlineMath(t.text);
      switch (t.type) {
        case 'text':
          return 'tokens' in t && t.tokens
            ? inline(t.tokens, base, sources)
            : prose(detab(decodeEntities(t.text)), base, sources);
        case 'escape':
          return base(detab(decodeEntities(t.text)));
        case 'strong':
          return chalk.bold(inline(t.tokens, (s) => hex(theme.cream)(s), sources));
        case 'em':
          return chalk.italic(inline(t.tokens, base, sources));
        case 'del':
          return chalk.strikethrough(inline(t.tokens, base, sources));
        case 'codespan':
          return hex(theme.code)(detab(t.text));
        case 'link': {
          const label = withoutReversal(inline(t.tokens, (s) => hex(theme.link).underline(s)));
          return t.text === t.href || t.href.startsWith('mailto:')
            ? label
            : `${label}${hex(theme.faint)(` (${withoutReversal(detab(decodeEntities(t.href)))})`)}`;
        }
        case 'image':
          return hex(theme.muted)(`[image: ${detab(decodeEntities(t.text || t.href))}]`);
        case 'br':
          return '\n';
        case 'html':
          return isLineBreak(t.text) ? '\n' : base(detab(t.text));
        case 'checkbox':
          // list() draws a task's box as its marker; in a list with blank lines the box is in the paragraph as well.
          return '';
        default:
          return base('raw' in t ? detab(String(t.raw)) : '');
      }
    })
    .join('');
}

function wrap(s: string, width: number, indent = ''): string {
  const w = Math.max(20, width - stringWidth(indent));
  return wrapAnsi(s, w, { hard: true })
    .split('\n')
    .map((l) => indent + l)
    .join('\n');
}

/**
 * Tabs, expanded. Ink measures a tab as zero columns but the terminal moves to the next tab stop, so a tab-indented
 * line is wider on screen than Ink thinks: the terminal wraps it into extra rows and the fullscreen view drifts off
 * the bottom. Everything shown in the transcript goes through this, so it also strips what would let untrusted text act
 * on the terminal (see displaySafe).
 */
export const detab = (s: string) => expandTabs(displaySafe(s));

/** Code blocks longer than this fold to their first lines until expanded (ctrl+o). */
const CODE_FOLD = 12;
const CODE_PEEK = 6;

export interface RenderOptions {
  /** A plan to approve: what can't be seen in it is written out (planText), where an answer leaves it out. */
  plan?: boolean;
  /** Fold long code blocks (the transcript's default; ctrl+o expands everything). */
  collapse?: boolean;
  /** Streaming: show the tail of a long open code block instead of its head. */
  tail?: boolean;
  /** Streaming: reuse the blocks drawn and the code highlighted in an earlier render of the same reply. */
  live?: LiveHighlight;
  /** The sources an answer's `[n]` link to (sourcesForItems); none for anything but an answer. */
  sources?: readonly Source[];
  /** The links defined in the parts of a text before this one (see splitStable). */
  links?: Links;
}

/** Lines of already-highlighted code re-highlighted in front of the new ones, for constructs that look back. */
const LIVE_CONTEXT = 20;

/** A point in a frozen block where highlighting ended outside every construct. */
interface Boundary {
  chars: number;
  rows: number;
  lines: number;
}

interface LiveBlock {
  key: string;
  /** The frozen source: whole lines, each ending in a newline. */
  src: string;
  rows: string[];
  boundaries: Boundary[];
}

/**
 * What a reply that is still streaming keeps between chunks: its blocks as they were last drawn, and the highlighted
 * rows of its code blocks. Every chunk re-renders the live text, and re-highlighting (and re-wrapping) a whole open
 * code block on each one made a long block quadratic: ~12 s of CPU for 1,000 lines shown in full. Lines are frozen
 * once they end outside every string and comment, so each chunk only highlights what came after. The new lines are
 * highlighted behind the last LIVE_CONTEXT frozen lines, because a few grammars match across lines from an earlier one
 * (a YAML `|` block); with that, every step of the test corpus matches highlighting the whole block (a construct
 * reaching back further than that could show differently until the reply finishes). The finished reply is always
 * rendered whole. Keep one per reply.
 */
export class LiveHighlight {
  /** Characters handed to the highlighter so far: tests check it grows with the block, not with its square. */
  work = 0;
  /** Blocks and list items drawn so far: tests check the same of them. */
  draws = 0;
  private blocks: LiveBlock[] = [];
  private last = new Map<string, string>();
  private drawn = new Map<string, string>();
  private context: unknown[] = [];

  /**
   * Each block drawn, reusing the last drawing of a block that is as it was: text that stays live while it waits for
   * a link's definition is the same on every chunk. `context` is what else a drawing depends on; when that changes,
   * everything is drawn again.
   */
  unchanged(tokens: Token[], context: unknown[], draw: (t: Token) => string): string[] {
    this.last = context.every((v, i) => v === this.context[i]) ? this.drawn : new Map();
    this.context = context;
    this.drawn = new Map();
    const before = this.draws;
    const all = tokens.map((t) => this.reuse(`${t.type}\0${t.raw}`, () => draw(t)));
    // What is inside a reused block was not asked for. The block can still change, and then its items are needed.
    if (this.draws === before) this.drawn = this.last;
    return all;
  }

  /**
   * One piece of a reply drawn, or its last drawing when `key` was drawn last time. A list is one block however long
   * it is, so its items are kept too: drawing 5,000 of them again for each word took 0.2 s.
   */
  reuse(key: string, draw: () => string): string {
    let text = this.last.get(key);
    if (text === undefined) {
      this.draws++;
      text = draw();
    }
    this.drawn.set(key, text);
    return text;
  }

  /** The rows of `src`, given `render` for the rows of a piece of it that starts at the beginning of a line. */
  rows(src: string, language: string, inner: number, render: (code: string) => string[]): string[] {
    const block = this.block(src, `${language}\0${inner}`);
    const pending = src.slice(block.src.length);
    const done = pending.slice(0, pending.lastIndexOf('\n') + 1);
    if (done) {
      const ctx = context(block);
      this.work += ctx.src.length + done.length;
      if (safeEndsAtRoot(ctx.src + done, language)) {
        this.work += ctx.src.length + done.length;
        // With its newline, as it is in the whole block; that leaves one empty row for the line after it to drop.
        block.rows.push(...render(ctx.src + done).slice(ctx.rows, -1));
        block.src += done;
        const last = block.boundaries[block.boundaries.length - 1];
        block.boundaries.push({ chars: block.src.length, rows: block.rows.length, lines: last.lines + count(done) });
      }
    }
    const ctx = context(block);
    const rest = src.slice(block.src.length);
    this.work += ctx.src.length + rest.length;
    return [...block.rows, ...render(ctx.src + rest).slice(ctx.rows)];
  }

  /** The block `src` continues (the longest frozen prefix for this language and width), or a new one. */
  private block(src: string, key: string): LiveBlock {
    let found: LiveBlock | undefined;
    for (const b of this.blocks)
      if (b.key === key && src.startsWith(b.src) && b.src.length >= (found?.src.length ?? 0)) found = b;
    if (found) return found;
    const block: LiveBlock = { key, src: '', rows: [], boundaries: [{ chars: 0, rows: 0, lines: 0 }] };
    this.blocks.push(block);
    if (this.blocks.length > 4) this.blocks.shift();
    return block;
  }
}

const count = (s: string) => s.split('\n').length - 1;

/** The frozen lines to highlight again in front of new ones: from the last boundary LIVE_CONTEXT lines back. */
function context(block: LiveBlock): { src: string; rows: number } {
  const end = block.boundaries[block.boundaries.length - 1];
  let start = block.boundaries[0];
  for (const b of block.boundaries) if (end.lines - b.lines >= LIVE_CONTEXT) start = b;
  return { src: block.src.slice(start.chars), rows: block.rows.length - start.rows };
}

const safeEndsAtRoot = (code: string, language: string) => {
  try {
    return endsAtRoot(code, language);
  } catch {
    return false;
  }
};

/** The columns inside a code block's panel, and a row of it: padded to the full width, so the background is a block. */
const panelInner = (width: number) => Math.max(20, width - 2);
const panelRow = (inner: number) => (l: string) =>
  chalk.bgHex(theme.panel2)(' ' + l + ' '.repeat(Math.max(0, inner - stringWidth(l))) + ' ');

/** The lines and arrowheads of a drawing, dimmer than its words. */
const FLOWCHART_LINES = /[\u2500-\u257f\u25b2-\u25c7]+/g;

/** A fenced block: a flowchart as its drawing when it can be drawn and fits, anything else as code. */
function fence(t: Tokens.Code, width: number, o: RenderOptions): string {
  const code = (note?: string) => codeBlock(detab(t.text), t.lang && detab(t.lang), width, o, note);
  // A plan stays source: a drawing leaves out comments and directives that its reader is approving.
  if (o.plan || !/^\s*mermaid\b/i.test(t.lang ?? '')) return code();
  // From the fence's first line on, so that Mermaid is there by the time a streaming chart is whole.
  void loadFlowcharts();
  const source = flowchartSource(t);
  const drawing = source === undefined ? undefined : drawFlowchart(source);
  if (!drawing) return code();
  const inner = panelInner(width);
  if (drawing.columns > inner) return code(`too wide to draw here (${drawing.columns} columns)`);
  const words = (l: string) => hex(theme.cream)(l.replace(FLOWCHART_LINES, (line) => hex(theme.muted)(line)));
  return [hex(theme.muted)('flowchart'), ...drawing.rows.map(words)].map(panelRow(inner)).join('\n');
}

/** A block of code in its panel. `note` is added to the line over it. */
function codeBlock(code: string, lang: string | undefined, width: number, o: RenderOptions, note?: string): string {
  const language = lang?.split(/\s/)[0]?.toLowerCase();
  let src = code.replace(/\n$/, '');
  const total = src.split('\n').length;
  // Fold before highlighting: no point colouring rows nobody sees.
  let hidden = 0;
  if (o.collapse && total > CODE_FOLD) {
    const all = src.split('\n');
    hidden = total - CODE_PEEK;
    src = (o.tail ? all.slice(-CODE_PEEK) : all.slice(0, CODE_PEEK)).join('\n');
  }
  const known = !!language && supportsLanguage(language);
  const colour = (s: string) => {
    try {
      return known && language ? highlight(s, { language, ignoreIllegals: true }) : hex(theme.cream)(s);
    } catch {
      return hex(theme.cream)(s);
    }
  };
  // A filled panel instead of a ruled box.
  const inner = panelInner(width);
  const row = panelRow(inner);
  const render = (s: string) =>
    colour(s)
      .split('\n')
      .flatMap((l) => wrapAnsi(l, inner, { hard: true, trim: false }).split('\n'))
      .map(row);
  const rows = o.live && known && language && !hidden ? o.live.rows(src, language, inner, render) : render(src);
  const label = hex(theme.muted)(language ?? 'code');
  const more = hidden
    ? hex(theme.faint)(
        ` · ${o.tail ? `${hidden} lines above` : `${hidden} more lines`} · ${o.tail ? 'writing…' : 'ctrl+o to expand'}`,
      )
    : hex(theme.faint)(total > 1 ? ` · ${total} lines` : '');
  if (!note) return [row(label + more), ...rows].join('\n');
  const head = wrapAnsi(label + more + hex(theme.faint)(` · ${note}`), inner, { hard: true }).split('\n');
  return [...head.map(row), ...rows].join('\n');
}

/** The narrowest a column is squeezed to; one that is narrower to begin with keeps its own width. */
export const COLUMN_MIN = 6;

/**
 * The width of each column of a box no wider than `width`: its widest cell, the widest column shrunk first so that
 * short columns keep their natural width. Columns are not shrunk under COLUMN_MIN, so many of them can still be wider.
 */
export function columnWidths(rows: string[][], width: number): number[] {
  // A cell with a <br> in it has more than one line, and is as wide as its longest.
  const cellWidth = (cell: string) => Math.max(...cell.split('\n').map((l) => stringWidth(l)));
  const widths = (rows[0] ?? []).map((_, i) => Math.max(...rows.map((r) => cellWidth(r[i] ?? ''))));
  let excess = widths.reduce((a, b) => a + b, 0) + widths.length * 3 + 1 - width;
  while (excess > 0) {
    const widest = widths.indexOf(Math.max(...widths));
    if (widths[widest] <= COLUMN_MIN) break;
    widths[widest]--;
    excess--;
  }
  return widths;
}

/**
 * A ruled table as lines: a header, a rule and the rows, a cell too long for its column wrapped onto more lines.
 * `numeric` sets a column against its right edge ('center' is markdown's other alignment). Only the rules are
 * coloured; cells are drawn as given.
 */
export function boxTable(
  header: string[],
  rows: string[][],
  numeric: readonly (boolean | 'center')[],
  width: number,
): string[] {
  const widths = columnWidths([header, ...rows], width);
  const b = (s: string) => hex(theme.border)(s);
  const line = (l: string, m: string, r: string) => b(l + widths.map((w) => '─'.repeat(w + 2)).join(m) + r);
  const renderRow = (cells: string[]) => {
    const wrapped = cells.map((cell, i) => wrapAnsi(cell ?? '', widths[i], { hard: true }).split('\n'));
    const height = Math.max(...wrapped.map((w) => w.length));
    const out: string[] = [];
    for (let k = 0; k < height; k++) {
      out.push(
        b('│') +
          wrapped
            .map((w, i) => {
              const s = w[k] ?? '';
              const pad = widths[i] - stringWidth(s);
              const left = numeric[i] === 'center' ? Math.floor(pad / 2) : numeric[i] ? pad : 0;
              return ' ' + ' '.repeat(left) + s + ' '.repeat(pad - left) + ' ';
            })
            .join(b('│')) +
          b('│'),
      );
    }
    return out;
  };
  return [
    line('╭', '┬', '╮'),
    ...renderRow(header),
    line('├', '┼', '┤'),
    ...rows.flatMap(renderRow),
    line('╰', '┴', '╯'),
  ];
}

function table(t: Tokens.Table, width: number, sources?: readonly Source[]): string {
  const head = t.header.map((h) => chalk.bold(inline(h.tokens, (s) => hex(theme.cream)(s), sources)));
  const rows = t.rows.map((r) => r.map((cell) => inline(cell.tokens, undefined, sources)));
  const align = t.align.map((a) => (a === 'center' ? 'center' : a === 'right'));
  return boxTable(head, rows, align, width).join('\n');
}

function list(t: Tokens.List, width: number, depth: number, o: RenderOptions = {}): string {
  const start = typeof t.start === 'number' ? t.start : 1;
  const numWidth = String(start + t.items.length - 1).length;
  return t.items
    .map((item, i) => {
      let marker: string;
      if (item.task) marker = item.checked ? hex(theme.ok)('✔') : hex(theme.muted)('○');
      else if (t.ordered) marker = hex(theme.accent)(`${String(start + i).padStart(numWidth)}.`);
      else marker = hex(theme.accent)(['•', '◦', '▪'][depth % 3]);
      const draw = () => listItem(item, marker, width, depth, o);
      return o.live ? o.live.reuse(`item\0${depth}\0${width}\0${marker}\0${item.raw}`, draw) : draw();
    })
    .join('\n');
}

function listItem(item: Tokens.ListItem, marker: string, width: number, depth: number, o: RenderOptions): string {
  const pad = ' '.repeat(stringWidth(marker) + 1);
  const parts: string[] = [];
  for (const child of item.tokens) {
    if (child.type === 'list')
      parts.push(list(child as Tokens.List, width - pad.length, depth + 1, o).replace(/^/gm, pad));
    else if (child.type === 'text' || child.type === 'paragraph') {
      const toks = 'tokens' in child && child.tokens ? child.tokens : [child];
      parts.push(wrap(inline(toks as Token[], undefined, o.sources), width, pad));
    } else if (child.type === 'checkbox' || child.type === 'def') continue;
    else parts.push(blocks([child], width - pad.length, depth + 1, o).replace(/^/gm, pad));
  }
  return `${marker} ${parts.join('\n').replace(/^\s+/, '')}`;
}

/** One block as styled text; empty when it draws nothing. */
function block(t: Token, width: number, depth: number, o: RenderOptions): string {
  if (isMathToken(t)) return displayMath(t.text);
  switch (t.type) {
    case 'heading': {
      const text = inline(t.tokens, undefined, o.sources);
      // A top-level heading takes the Covey ramp; a second-level one a chestnut bar.
      if (t.depth === 1) return chalk.bold(gradient(stripVTControlCharacters(text)));
      if (t.depth === 2) return chalk.bold(hex(theme.accent2)('▍') + ' ' + hex(theme.cream)(text));
      return chalk.bold(hex(theme.cream)(text));
    }
    case 'paragraph':
      return wrap(
        inline(t.tokens, (s) => hex(theme.text)(s), o.sources),
        width,
      );
    case 'text':
      return wrap(
        inline('tokens' in t && t.tokens ? t.tokens : [t], (s) => hex(theme.text)(s), o.sources),
        width,
      );
    case 'code':
      return fence(t as Tokens.Code, width, o);
    case 'list':
      return list(t as Tokens.List, width, depth, o);
    case 'blockquote':
      return blocks(t.tokens ?? [], width - 2, depth, o)
        .split('\n')
        .map((l) => hex(theme.accent2)('▎ ') + chalk.italic(hex(theme.muted)(l)))
        .join('\n');
    case 'table':
      return table(t as Tokens.Table, width, o.sources);
    case 'hr':
      return gradient('─'.repeat(Math.min(width, 60)), [theme.border, theme.accent, theme.accent2, theme.border]);
    case 'html':
      return isLineBreak(t.text) ? '' : hex(theme.muted)(detab(t.text).trim());
    case 'space':
    // A link definition (`[d]: https://…`): marked has already put its address on the links that use it.
    case 'def':
      return '';
    default:
      return 'raw' in t ? detab(String(t.raw)).trim() : '';
  }
}

/** Blocks one under the other, a blank row between them. */
const stack = (drawn: string[]) => drawn.filter((s) => s !== '').join('\n\n');

const blocks = (tokens: Token[], width: number, depth: number, o: RenderOptions): string =>
  stack(tokens.map((t) => block(t, width, depth, o)));

export function renderMarkdown(src: string, width = process.stdout.columns || 80, o: RenderOptions = {}): string {
  // Line breaks first: detab would take a lone carriage return out as a control character.
  src = detab(o.plan ? planText(src) : plainBreaks(src));
  const w = Math.max(30, width);
  try {
    const tokens = lex(src, o.links);
    if (o.plan) showWholePlan(tokens, LEXER);
    else keepUnusedDefinitions(tokens, LEXER, o.links);
    if (!o.live) return blocks(tokens, w, 0, o);
    // What a block's drawing depends on besides its own text.
    const context = [w, o.collapse, o.tail, o.sources, JSON.stringify(tokens.links), flowchartsLoaded()];
    return stack(o.live.unchanged(tokens, context, (t) => block(t, w, 0, o)));
  } catch {
    return src;
  }
}

/**
 * Blocks a blank line does not end: a list (an indented paragraph goes on), indented code, HTML such as `<pre>`, and
 * the title of a list of sources, which decides whether the definitions under it are shown, or a line of that list.
 */
const staysOpen = (t: Token) =>
  t.type === 'list' ||
  t.type === 'html' ||
  (t.type === 'code' && t.codeBlockStyle === 'indented') ||
  t.type === 'def' ||
  introducesDefinitions(t);

/**
 * Whether text still to come can change how a finished block's words are drawn: `[docs][d]` and `[1]` become links
 * when their definition arrives, and an `<a>` left open stops addresses after it from being links.
 */
function waitsForMore(block: Token): boolean {
  let waits = false;
  LEXER.walkTokens([block], (t) => {
    if (t.type === 'text') waits ||= !t.tokens && t.text.includes('[');
    else if (t.type === 'html') waits ||= 'inLink' in t && !!t.inLink;
  });
  return waits;
}

/**
 * Whether the last block can still become a definition: the address of `[1]:` can be on the next line, and its title can
 * run on there. When a part before defines that number, it reads as a link, and waits for nothing else.
 */
const canBecomeDefinition = (block: Token): boolean =>
  block.type === 'paragraph' && /^ {0,3}\[(?:\\.|[^\]\\])+\]:/.test(block.raw);

/**
 * How many lines a block that waits (waitsForMore) stays live for. A model puts its definitions at the end, so nearly
 * every answer fits. Without a limit a very long answer with a `[1]` near its top would never be committed in pieces,
 * and all of it would be drawn again on every chunk, for a definition that rarely comes.
 */
const DEFINITION_WAIT = 100;

/** The blocks of `src`; undefined when the lexer gives up on it, which must not end the turn. */
function lexed(src: string, links?: Links) {
  try {
    return lex(src, links);
  } catch {
    return undefined;
  }
}

/** Where an address is first defined: the number of the block. */
interface DefinedAt {
  block: number;
  /** Whether it is left out once a link uses it. One in a list of sources, a bullet or a quote is not. */
  untilUsed: boolean;
  /** Whether a link still to come may use it: as long as a link waits for its definition (DEFINITION_WAIT). */
  waits: boolean;
}

/**
 * For each block, whether a cut after it would part a definition from what it is drawn with: a link or a picture that
 * takes its address from it, the first link to that address (keepUnusedDefinitions), or the title and the lines before
 * it in a list of sources. A link goes with the definition of its own label, as two labels can have one address.
 * `above` are the links defined in the parts before, which need nothing more.
 */
function tiedToNext(tokens: TokensList, above: Links, lineCount: number): boolean[] {
  const tied = tokens.map(() => false);
  const listed = listedDefinitions(tokens);
  let before = 0;
  for (const [i, t] of tokens.entries()) {
    if (listed.has(t)) tied[before] = true;
    if (t.type !== 'space') before = i;
  }
  if (Object.keys(tokens.links).length === Object.keys(above).length) return tied;
  const given = new Set(Object.values(above).map((link) => link.href));
  const defined = new Map<string, DefinedAt>();
  const firstLink = new Map<string, number>();
  const labels = new Set(Object.keys(above));
  const firstUse = new Map<string, number>();
  let line = 0;
  for (const [block, top] of tokens.entries()) {
    const waits = lineCount - line <= DEFINITION_WAIT;
    LEXER.walkTokens([top], (t) => {
      const { href } = t as Tokens.Link;
      if (isReference(t)) {
        const label = labelOf(t);
        if (!firstUse.has(label)) firstUse.set(label, block);
        if (t.type === 'link' && !firstLink.has(href)) firstLink.set(href, block);
      } else if (t.type === 'def') {
        if (!labels.has(t.tag)) tied.fill(true, firstUse.get(t.tag) ?? block, block);
        labels.add(t.tag);
        if (!given.has(href) && !defined.has(href))
          defined.set(href, { block, untilUsed: t === top && !listed.has(t), waits });
      }
    });
    line += count(top.raw);
  }
  for (const [href, { block, untilUsed, waits }] of defined) {
    if (!untilUsed) continue;
    const link = firstLink.get(href) ?? (waits ? tokens.length : block);
    tied.fill(true, Math.min(block, link), Math.max(block, link));
  }
  return tied;
}

/** An escape sequence can run on to the end of the text (see displaySafe), whatever blocks it crosses. */
const ESCAPES = /[\x1b\x80-\x9f]/;

/**
 * Split streaming Markdown into a stable prefix (safe to render permanently) and the live tail. The rule: whatever
 * comes next, the prefix and the rest drawn one after the other are what the whole reply draws (the one exception is
 * a link and its definition more than DEFINITION_WAIT lines apart). So the cut is at a blank line between two top-level
 * blocks as the lexer reads them, after a block that nothing can add to any more.
 *
 * A definition is never cut apart from what it is drawn with (tiedToNext). Later links can be cut from it, so `links` go
 * along: draw the stable part with what the last call returned, which this one takes, and the rest with what this one
 * returns.
 */
export function splitStable(text: string, links: Links = {}): [stable: string, rest: string, links: Links] {
  // The last line may still grow into something else ("2" into "2. next item"), so only whole lines are read.
  const complete = text.slice(0, text.lastIndexOf('\n') + 1).replace(/\r\n?/g, '\n');
  if (!/\n[ \t]*\n/.test(complete) || ESCAPES.test(text)) return ['', text, links];
  const tokens = lexed(detab(complete), links);
  if (!tokens) return ['', text, links];
  const lines = complete.split('\n');
  const tied = tiedToNext(tokens, links, lines.length);
  const lastBlock = tokens.findLastIndex((t) => t.type !== 'space');
  // Counted in lines: detab changes how long a line is, never how many there are.
  let line = 0;
  let cut: { end: number; next: number } | undefined;
  // The cut for when the next block waits. A title or a definition goes with it: `[1]:` with its address on the line
  // after is a definition once that line is there, and what stands above it decides whether it is shown.
  let beforeWait = cut;
  for (const [i, t] of tokens.entries()) {
    const last = i === tokens.length - 1;
    if (lines.length - line <= DEFINITION_WAIT && (waitsForMore(t) || (last && canBecomeDefinition(t)))) {
      cut = beforeWait;
      break;
    }
    const end = line + count(t.raw);
    // A block that runs to the end of the text (an open fence) has no space after it.
    const next = tokens[i + 1];
    if (t.type !== 'space' && !tied[i] && next?.type === 'space' && (i < lastBlock || !staysOpen(t)))
      cut = { end, next: end + count(next.raw) };
    if (t.type !== 'space' && t.type !== 'def' && !introducesDefinitions(t)) beforeWait = cut;
    line = end;
  }
  if (!cut) return ['', text, links];
  const partial = text.slice(text.lastIndexOf('\n') + 1);
  const stable = lines.slice(0, cut.end + 1).join('\n');
  return [stable, lines.slice(cut.next).join('\n') + partial, lexed(detab(stable), links)?.links ?? links];
}
