import chalk from 'chalk';
import { createRequire } from 'node:module';
import { marked, type Token, type Tokens } from 'marked';
import stringWidth from 'string-width';
import wrapAnsi from 'wrap-ansi';
import { theme } from './theme';

// cli-highlight registers every highlight.js language when it loads: only pay for that once a code block appears.
type Highlighter = typeof import('cli-highlight');
let highlighter: Highlighter | undefined;
const hl = () => (highlighter ??= createRequire(import.meta.url)('cli-highlight') as Highlighter);
const highlight: Highlighter['highlight'] = (code, opts) => hl().highlight(code, opts);
const supportsLanguage: Highlighter['supportsLanguage'] = (lang) => hl().supportsLanguage(lang);

const hex = (h: string) => chalk.hex(h);

const ENTITIES: Record<string, string> = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&nbsp;': ' ' };
const unescape = (s: string) => s.replace(/&(amp|lt|gt|quot|#39|nbsp);/g, (m) => ENTITIES[m] ?? m);

function inline(tokens: Token[] | undefined, base: (s: string) => string = (s) => s): string {
  if (!tokens) return '';
  return tokens
    .map((t) => {
      switch (t.type) {
        case 'text':
          return 'tokens' in t && t.tokens ? inline(t.tokens, base) : base(unescape(t.text));
        case 'escape':
          return base(unescape(t.text));
        case 'strong':
          return chalk.bold(inline(t.tokens, (s) => hex(theme.cream)(s)));
        case 'em':
          return chalk.italic(inline(t.tokens, base));
        case 'del':
          return chalk.strikethrough(inline(t.tokens, base));
        case 'codespan':
          return hex(theme.code)(unescape(t.text));
        case 'link': {
          const label = inline(t.tokens, (s) => hex(theme.link).underline(s));
          return t.text === t.href || t.href.startsWith('mailto:') ? label : `${label}${hex(theme.faint)(` (${t.href})`)}`;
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

function codeBlock(code: string, lang: string | undefined, width: number): string {
  const language = lang?.split(/\s/)[0]?.toLowerCase();
  let body = code.replace(/\n$/, '');
  try {
    if (language && supportsLanguage(language)) body = highlight(body, { language, ignoreIllegals: true });
    else body = hex(theme.cream)(body);
  } catch {
    body = hex(theme.cream)(body);
  }
  const bar = hex(theme.border)('│');
  const label = language ? hex(theme.muted)(` ${language} `) : '';
  const top = hex(theme.border)('╭─') + label + hex(theme.border)('─'.repeat(Math.max(2, Math.min(width - 4, 40) - stringWidth(label))));
  const lines = body.split('\n').map((l) => `${bar} ${l}`);
  return [top, ...lines, hex(theme.border)('╰─')].join('\n');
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
  return [line('╭', '┬', '╮'), renderRow(head), line('├', '┼', '┤'), ...rows.map(renderRow), line('╰', '┴', '╯')].join('\n');
}

function list(t: Tokens.List, width: number, depth: number): string {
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
        if (child.type === 'list') parts.push(list(child as Tokens.List, width - pad.length, depth + 1).replace(/^/gm, pad));
        else if (child.type === 'text' || child.type === 'paragraph') {
          const toks = 'tokens' in child && child.tokens ? child.tokens : [child];
          parts.push(wrap(inline(toks as Token[]), width, pad, ''));
        } else if (child.type === 'checkbox') continue;
        else parts.push(blocks([child], width - pad.length, depth + 1).replace(/^/gm, pad));
      }
      return `${marker} ${parts.join('\n').replace(/^\s+/, '')}`;
    })
    .join('\n');
}

function blocks(tokens: Token[], width: number, depth = 0): string {
  const out: string[] = [];
  for (const t of tokens) {
    switch (t.type) {
      case 'heading': {
        const text = inline(t.tokens);
        if (t.depth === 1) out.push(chalk.bold(hex(theme.accent)(text)));
        else if (t.depth === 2) out.push(chalk.bold(hex(theme.accent)('▍') + ' ' + hex(theme.cream)(text)));
        else out.push(chalk.bold(hex(theme.cream)(text)));
        break;
      }
      case 'paragraph':
        out.push(wrap(inline(t.tokens, (s) => hex(theme.text)(s)), width));
        break;
      case 'text':
        out.push(wrap(inline('tokens' in t && t.tokens ? t.tokens : [t], (s) => hex(theme.text)(s)), width));
        break;
      case 'code':
        out.push(codeBlock(t.text, t.lang, width));
        break;
      case 'list':
        out.push(list(t as Tokens.List, width, depth));
        break;
      case 'blockquote': {
        const inner = blocks(t.tokens ?? [], width - 2, depth);
        out.push(inner.split('\n').map((l) => hex(theme.accent2)('▎ ') + chalk.italic(hex(theme.muted)(l))).join('\n'));
        break;
      }
      case 'table':
        out.push(table(t as Tokens.Table, width));
        break;
      case 'hr':
        out.push(hex(theme.border)('─'.repeat(Math.min(width, 60))));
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

export function renderMarkdown(src: string, width = process.stdout.columns || 80): string {
  try {
    return blocks(marked.lexer(src, { gfm: true }), Math.max(30, width));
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
