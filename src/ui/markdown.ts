import { createRequire } from 'node:module';
import { stripVTControlCharacters } from 'node:util';
import chalk from 'chalk';
import { Marked, type Token, type Tokens } from 'marked';
import stringWidth from 'string-width';
import wrapAnsi from 'wrap-ansi';
import { citationPieces, findCitations, type Source } from '../interaction/citations';
import { linksEnabled, quietWebLink } from '../links';
import { isMathToken, MATH_EXTENSIONS } from '../util/mathsyntax';
import { displaySafe } from '../util/text';
import { gradient } from './gradient';
import { expandTabs } from './graphemes';
import { latexToUnicode } from './latex';
import { theme } from './theme';

/** The terminal's own marked, with LaTeX math (src/util/mathsyntax.ts), so nothing else that lexes is changed. */
const LEXER = new Marked({ gfm: true, extensions: MATH_EXTENSIONS });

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

const ENTITIES: Record<string, string> = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
  '&nbsp;': ' ',
};
const decodeEntities = (s: string) => s.replace(/&(amp|lt|gt|quot|#39|nbsp);/g, (m) => ENTITIES[m] ?? m);

/** Math drawn in the terminal: its Unicode approximation, in the cream bold text uses, a shade apart from the words. */
const mathStyle = (s: string) => hex(theme.cream)(s);

/** Inline math on one line: a display that breaks lines (`\\`) is joined with semicolons where it sits. */
const inlineMath = (tex: string) => mathStyle(latexToUnicode(tex).split('\n').join('; '));

/** A display block: each line on its own, indented under the paragraph before it. */
const displayMath = (tex: string) =>
  latexToUnicode(tex)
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

/** Inline tokens as styled text. `sources` link the citations in prose; a link's own text gets none. */
function inline(tokens: Token[] | undefined, base: Style = (s) => s, sources?: readonly Source[]): string {
  if (!tokens) return '';
  return tokens
    .map((t) => {
      if (isMathToken(t)) return inlineMath(t.text);
      switch (t.type) {
        case 'text':
          return 'tokens' in t && t.tokens
            ? inline(t.tokens, base, sources)
            : prose(decodeEntities(t.text), base, sources);
        case 'escape':
          return base(decodeEntities(t.text));
        case 'strong':
          return chalk.bold(inline(t.tokens, (s) => hex(theme.cream)(s), sources));
        case 'em':
          return chalk.italic(inline(t.tokens, base, sources));
        case 'del':
          return chalk.strikethrough(inline(t.tokens, base, sources));
        case 'codespan':
          return hex(theme.code)(t.text);
        case 'link': {
          const label = inline(t.tokens, (s) => hex(theme.link).underline(s));
          return t.text === t.href || t.href.startsWith('mailto:')
            ? label
            : `${label}${hex(theme.faint)(` (${t.href})`)}`;
        }
        case 'image':
          return hex(theme.muted)(`[image: ${t.text || t.href}]`);
        case 'br':
          return '\n';
        case 'html':
          return base(t.text);
        default:
          return base('raw' in t ? String(t.raw) : '');
      }
    })
    .join('');
}

function wrap(s: string, width: number, indent = '', firstIndent = indent): string {
  const w = Math.max(20, width - stringWidth(indent));
  return wrapAnsi(s, w, { hard: true })
    .split('\n')
    .map((l, i) => (i === 0 ? firstIndent : indent) + l)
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
  /** Fold long code blocks (the transcript's default; ctrl+o expands everything). */
  collapse?: boolean;
  /** Streaming: show the tail of a long open code block instead of its head. */
  tail?: boolean;
  /** Streaming: reuse the rows of code already highlighted in an earlier render of the same reply. */
  live?: LiveHighlight;
  /** The sources an answer's `[n]` link to (sourcesForItems); none for anything but an answer. */
  sources?: readonly Source[];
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
 * The highlighted rows of the code blocks in a reply that is still streaming. Every chunk re-renders the live
 * text, and re-highlighting (and re-wrapping) a whole open code block on each one made a long block quadratic:
 * ~12 s of CPU for 1,000 lines shown in full. Lines are frozen once they end outside every string and comment, so
 * each chunk only highlights what came after. The new lines are highlighted behind the last LIVE_CONTEXT frozen
 * lines, because a few grammars match across lines from an earlier one (a YAML `|` block); with that, every step
 * of the test corpus matches highlighting the whole block (a construct reaching back further than that could show
 * differently until the reply finishes). The finished reply is always rendered whole. Keep one
 * per reply.
 */
export class LiveHighlight {
  /** Characters handed to the highlighter so far: tests check it grows with the block, not with its square. */
  work = 0;
  private blocks: LiveBlock[] = [];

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

function codeBlock(code: string, lang: string | undefined, width: number, o: RenderOptions = {}): string {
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
  // A filled panel instead of a ruled box: every row padded to the full width so the background reads as a block.
  const inner = Math.max(20, width - 2);
  const bg = chalk.bgHex(theme.panel2);
  const row = (l: string) => bg(' ' + l + ' '.repeat(Math.max(0, inner - stringWidth(l))) + ' ');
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
  return [row(label + more), ...rows].join('\n');
}

/** The narrowest a column is squeezed to; one that is narrower to begin with keeps its own width. */
export const COLUMN_MIN = 6;

/**
 * The width of each column of a box no wider than `width`: its widest cell, the widest column shrunk first so that
 * short columns keep their natural width. Columns are not shrunk under COLUMN_MIN, so many of them can still be wider.
 */
export function columnWidths(rows: string[][], width: number): number[] {
  const widths = (rows[0] ?? []).map((_, i) => Math.max(...rows.map((r) => stringWidth(r[i] ?? ''))));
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
      const pad = ' '.repeat(stringWidth(marker) + 1);
      const parts: string[] = [];
      for (const child of item.tokens) {
        if (child.type === 'list')
          parts.push(list(child as Tokens.List, width - pad.length, depth + 1, o).replace(/^/gm, pad));
        else if (child.type === 'text' || child.type === 'paragraph') {
          const toks = 'tokens' in child && child.tokens ? child.tokens : [child];
          parts.push(wrap(inline(toks as Token[], undefined, o.sources), width, pad, ''));
        } else if (child.type === 'checkbox') continue;
        else parts.push(blocks([child], width - pad.length, depth + 1, o).replace(/^/gm, pad));
      }
      return `${marker} ${parts.join('\n').replace(/^\s+/, '')}`;
    })
    .join('\n');
}

function blocks(tokens: Token[], width: number, depth = 0, o: RenderOptions = {}): string {
  const out: string[] = [];
  for (const t of tokens) {
    if (isMathToken(t)) {
      out.push(displayMath(t.text));
      continue;
    }
    switch (t.type) {
      case 'heading': {
        const text = inline(t.tokens, undefined, o.sources);
        // A top-level heading takes the Covey ramp; a second-level one a chestnut bar.
        if (t.depth === 1) out.push(chalk.bold(gradient(stripVTControlCharacters(text))));
        else if (t.depth === 2) out.push(chalk.bold(hex(theme.accent2)('▍') + ' ' + hex(theme.cream)(text)));
        else out.push(chalk.bold(hex(theme.cream)(text)));
        break;
      }
      case 'paragraph':
        out.push(
          wrap(
            inline(t.tokens, (s) => hex(theme.text)(s), o.sources),
            width,
          ),
        );
        break;
      case 'text':
        out.push(
          wrap(
            inline('tokens' in t && t.tokens ? t.tokens : [t], (s) => hex(theme.text)(s), o.sources),
            width,
          ),
        );
        break;
      case 'code':
        out.push(codeBlock(t.text, t.lang, width, o));
        break;
      case 'list':
        out.push(list(t as Tokens.List, width, depth, o));
        break;
      case 'blockquote': {
        const inner = blocks(t.tokens ?? [], width - 2, depth, o);
        out.push(
          inner
            .split('\n')
            .map((l) => hex(theme.accent2)('▎ ') + chalk.italic(hex(theme.muted)(l)))
            .join('\n'),
        );
        break;
      }
      case 'table':
        out.push(table(t as Tokens.Table, width, o.sources));
        break;
      case 'hr':
        out.push(gradient('─'.repeat(Math.min(width, 60)), [theme.border, theme.accent, theme.accent2, theme.border]));
        break;
      case 'html':
        out.push(hex(theme.muted)(t.text.trim()));
        break;
      case 'space':
        break;
      default:
        if ('raw' in t) out.push(String(t.raw).trim());
    }
  }
  return out.filter((s) => s !== '').join('\n\n');
}

export function renderMarkdown(src: string, width = process.stdout.columns || 80, o: RenderOptions = {}): string {
  src = detab(src);
  try {
    return blocks(LEXER.lexer(src), Math.max(30, width), 0, o);
  } catch {
    return src;
  }
}

/**
 * Split streaming markdown into a stable prefix (safe to render permanently) and the live tail.
 * We only cut at blank lines outside fenced code blocks.
 */
export function splitStable(text: string): [stable: string, rest: string] {
  let inFence = false;
  let fenceChar = '';
  let cut = -1;
  let offset = 0;
  const lines = text.split('\n');
  for (let i = 0; i < lines.length - 1; i++) {
    const line = lines[i];
    const m = line.match(/^\s{0,3}(`{3,}|~{3,})/);
    if (m) {
      if (!inFence) {
        inFence = true;
        fenceChar = m[1][0];
      } else if (m[1][0] === fenceChar) inFence = false;
    }
    offset += line.length + 1;
    if (!inFence && line.trim() === '' && i > 0) cut = offset;
  }
  if (cut <= 0) return ['', text];
  // Don't split a list or table from its continuation: only cut if the next block isn't indented continuation.
  const rest = text.slice(cut);
  if (/^\s{2,}\S/.test(rest)) return ['', text];
  return [text.slice(0, cut).trimEnd(), rest];
}
