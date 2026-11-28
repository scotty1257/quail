import { createRequire } from 'node:module';
import { stripVTControlCharacters } from 'node:util';
import chalk from 'chalk';
import { marked, type Token, type Tokens } from 'marked';
import stringWidth from 'string-width';
import wrapAnsi from 'wrap-ansi';
import { gradient } from './gradient';
import { expandTabs } from './graphemes';
import { theme } from './theme';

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

function inline(tokens: Token[] | undefined, base: (s: string) => string = (s) => s): string {
  if (!tokens) return '';
  return tokens
    .map((t) => {
      switch (t.type) {
        case 'text':
          return 'tokens' in t && t.tokens ? inline(t.tokens, base) : base(decodeEntities(t.text));
        case 'escape':
          return base(decodeEntities(t.text));
        case 'strong':
          return chalk.bold(inline(t.tokens, (s) => hex(theme.cream)(s)));
        case 'em':
          return chalk.italic(inline(t.tokens, base));
        case 'del':
          return chalk.strikethrough(inline(t.tokens, base));
        case 'codespan':
          return hex(theme.code)(decodeEntities(t.text));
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
 * the bottom. Everything shown in the transcript goes through this.
 */
export const detab = (s: string) => expandTabs(s);

/** Code blocks longer than this fold to their first lines until expanded (ctrl+o). */
export const CODE_FOLD = 12;
const CODE_PEEK = 6;

export interface RenderOptions {
  /** Fold long code blocks (the transcript's default; ctrl+o expands everything). */
  collapse?: boolean;
  /** Streaming: show the tail of a long open code block instead of its head. */
  tail?: boolean;
}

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
  let body: string;
  try {
    body =
      language && supportsLanguage(language)
        ? highlight(src, { language, ignoreIllegals: true })
        : hex(theme.cream)(src);
  } catch {
    body = hex(theme.cream)(src);
  }
  // A filled panel instead of a ruled box: every row padded to the full width so the background reads as a block.
  const inner = Math.max(20, width - 2);
  const bg = chalk.bgHex(theme.panel2);
  const row = (l: string) => bg(' ' + l + ' '.repeat(Math.max(0, inner - stringWidth(l))) + ' ');
  const rows = body.split('\n').flatMap((l) => wrapAnsi(l, inner, { hard: true, trim: false }).split('\n'));
  const label = hex(theme.muted)(language ?? 'code');
  const more = hidden
    ? hex(theme.faint)(
        ` · ${o.tail ? `${hidden} lines above` : `${hidden} more lines`} · ${o.tail ? 'writing…' : 'ctrl+o to expand'}`,
      )
    : hex(theme.faint)(total > 1 ? ` · ${total} lines` : '');
  const out = [row(label + more), ...rows.map(row)];
  return out.join('\n');
}

function table(t: Tokens.Table, width: number): string {
  const head = t.header.map((h) => chalk.bold(inline(h.tokens, (s) => hex(theme.cream)(s))));
  const rows = t.rows.map((r) => r.map((cell) => inline(cell.tokens)));
  const all = [head, ...rows];
  const widths = head.map((_, i) => Math.max(...all.map((r) => stringWidth(r[i] ?? ''))));
  const total = widths.reduce((a, b) => a + b, 0) + widths.length * 3 + 1;
  // Shrink the widest column first so short columns keep their natural width.
  let excess = total - width;
  while (excess > 0) {
    const widest = widths.indexOf(Math.max(...widths));
    if (widths[widest] <= 6) break;
    widths[widest]--;
    excess--;
  }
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
              const align = t.align[i];
              const left = align === 'right' ? pad : align === 'center' ? Math.floor(pad / 2) : 0;
              return ' ' + ' '.repeat(left) + s + ' '.repeat(pad - left) + ' ';
            })
            .join(b('│')) +
          b('│'),
      );
    }
    return out.join('\n');
  };
  return [line('╭', '┬', '╮'), renderRow(head), line('├', '┼', '┤'), ...rows.map(renderRow), line('╰', '┴', '╯')].join(
    '\n',
  );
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
          parts.push(wrap(inline(toks as Token[]), width, pad, ''));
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
    switch (t.type) {
      case 'heading': {
        const text = inline(t.tokens);
        // A top-level heading takes the twilight gradient; a second-level one an orchid bar.
        if (t.depth === 1) out.push(chalk.bold(gradient(stripVTControlCharacters(text))));
        else if (t.depth === 2) out.push(chalk.bold(hex(theme.accent2)('▍') + ' ' + hex(theme.cream)(text)));
        else out.push(chalk.bold(hex(theme.cream)(text)));
        break;
      }
      case 'paragraph':
        out.push(
          wrap(
            inline(t.tokens, (s) => hex(theme.text)(s)),
            width,
          ),
        );
        break;
      case 'text':
        out.push(
          wrap(
            inline('tokens' in t && t.tokens ? t.tokens : [t], (s) => hex(theme.text)(s)),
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
        out.push(table(t as Tokens.Table, width));
        break;
      case 'hr':
        out.push(
          gradient('─'.repeat(Math.min(width, 60)), [
            theme.border,
            theme.accent,
            theme.accent2,
            theme.rose,
            theme.border,
          ]),
        );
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
    return blocks(marked.lexer(src, { gfm: true }), Math.max(30, width), 0, o);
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
