/**
 * A small syntax tokenizer for code blocks. It is hand-written because the browser client may only depend on react,
 * zod and marked, and a code block only needs comments, strings, numbers and keywords coloured.
 */

/** What a piece of code is, for colouring. Undefined kind is plain text. */
export type TokenKind = 'comment' | 'string' | 'number' | 'keyword' | 'added' | 'removed' | 'meta';
export interface CodeToken {
  text: string;
  kind?: TokenKind;
}

/** How one family of languages writes comments and strings, plus its reserved words. */
interface Definition {
  /** Regex source of the line-comment opener, if any. */
  line?: string;
  block?: boolean;
  /** Quote characters that open a string ending on the same line (backtick strings may span lines). */
  quotes: string;
  /** Python-style triple-quoted strings. */
  triple?: boolean;
  keywords: string;
  ignoreCase?: boolean;
}

const C_LIKE: Definition = { line: '//', block: true, quotes: `"'\``, keywords: '' };
const HASH: Definition = { line: '(?<!\\S)#', quotes: `"'`, keywords: '' };

const DEFINITIONS: Record<string, Definition> = {
  ts: {
    ...C_LIKE,
    keywords:
      'const let var function return if else for while do switch case break continue new class extends import export from default async await try catch finally throw typeof instanceof in of this null undefined true false interface type enum implements void',
  },
  json: { quotes: '"', keywords: 'true false null' },
  go: {
    ...C_LIKE,
    keywords:
      'func var const type struct interface map chan package import return if else for range switch case default break continue go defer select nil true false fallthrough goto',
  },
  rust: {
    ...C_LIKE,
    quotes: '"',
    keywords:
      'fn let mut const struct enum impl trait pub use mod match if else for while loop return break continue self Self as in ref move where type static async await unsafe true false crate dyn',
  },
  c: {
    ...C_LIKE,
    quotes: `"'`,
    keywords:
      'int char float double void long short unsigned signed struct union enum typedef static const extern return if else for while do switch case default break continue sizeof goto volatile register NULL',
  },
  cpp: {
    ...C_LIKE,
    quotes: `"'`,
    keywords:
      'int char float double void bool long short unsigned class struct namespace template typename using public private protected virtual const static return if else for while do switch case break continue new delete try catch throw nullptr true false auto this',
  },
  java: {
    ...C_LIKE,
    quotes: `"'`,
    keywords:
      'class interface enum extends implements public private protected static final abstract void int long double float boolean char byte new return if else for while do switch case break continue try catch finally throw throws import package this super null true false',
  },
  swift: {
    ...C_LIKE,
    quotes: '"',
    keywords:
      'let var func class struct enum protocol extension import return if else guard for while in switch case default break continue init self nil true false try catch throw throws async await public private static',
  },
  kotlin: {
    ...C_LIKE,
    quotes: `"'`,
    keywords:
      'val var fun class object interface enum import package return if else for while do when break continue try catch finally throw is in as null true false this super override open data sealed suspend',
  },
  css: {
    ...C_LIKE,
    line: undefined,
    quotes: `"'`,
    keywords: 'important inherit initial unset none auto var calc url rgb rgba hsl @media @import @keyframes',
  },
  python: {
    ...HASH,
    triple: true,
    keywords:
      'def class return if elif else for while in not and or is import from as with try except finally raise pass break continue lambda yield None True False global async await del assert',
  },
  bash: {
    ...HASH,
    keywords: 'if then else elif fi for in do done while case esac function return export local',
  },
  toml: { ...HASH, keywords: 'true false null' },
  yaml: { ...HASH, keywords: 'true false null' },
  ruby: {
    ...HASH,
    keywords:
      'def end class module if elsif else unless while until for in do begin rescue ensure return yield self nil true false require and or not then case when',
  },
  sql: {
    line: '--',
    quotes: "'",
    ignoreCase: true,
    keywords:
      'select from where insert into values update set delete create table drop alter index join left right inner outer on group by order having limit offset as and or not null is in like distinct union primary key default',
  },
};

// biome-ignore format: one alias per word reads better packed
const ALIASES: Record<string, string> = {
  typescript: 'ts', tsx: 'ts', js: 'ts', jsx: 'ts', javascript: 'ts', mjs: 'ts', rs: 'rust', 'c++': 'cpp', cc: 'cpp',
  kt: 'kotlin', py: 'python', sh: 'bash', zsh: 'bash', shell: 'bash', yml: 'yaml', rb: 'ruby', golang: 'go',
  patch: 'diff',
};

/** The language names this file knows, after alias folding (e.g. 'typescript' → 'ts'). */
export function knownLanguage(lang: string | undefined): string | undefined {
  const name = lang?.trim().toLowerCase();
  if (!name) return undefined;
  const folded = ALIASES[name] ?? name;
  return folded === 'diff' || folded in DEFINITIONS ? folded : undefined;
}

interface Scanner {
  pattern: RegExp;
  keywords: Set<string>;
  ignoreCase: boolean;
}

const scanners = new Map<string, Scanner>();

/**
 * One sticky regex per language. Every alternative consumes forward and the alternatives inside a string are
 * disjoint, so a scan is linear. Unterminated constructs match to the end on purpose: a code block is highlighted
 * while it is still streaming, and the rest of the text belongs to the string or comment that has just opened.
 */
function scannerFor(name: string, def: Definition): Scanner {
  const cached = scanners.get(name);
  if (cached) return cached;
  const strings: string[] = [];
  if (def.triple) strings.push('"""[^]*?(?:"""|$)', "'''[^]*?(?:'''|$)");
  for (const q of def.quotes) {
    const body = q === '`' ? '[^`\\\\]|\\\\[^]' : `[^${q}\\\\\\n]|\\\\[^]`;
    strings.push(`${q}(?:${body})*${q}?`);
  }
  const comments = [def.line ? `${def.line}[^\\n]*` : '', def.block ? '/\\*[^]*?(?:\\*/|$)' : ''].filter(Boolean);
  const parts = [
    `(?<comment>${comments.join('|') || '(?!)'})`,
    `(?<string>${strings.join('|') || '(?!)'})`,
    '(?<number>0[xX][\\da-fA-F_]+|\\d[\\d_]*(?:\\.\\d+)?(?:[eE][+-]?\\d+)?)',
    '(?<word>[A-Za-z_$@][\\w$]*)',
  ];
  const keywords = new Set(def.ignoreCase ? def.keywords.toLowerCase().split(' ') : def.keywords.split(' '));
  const scanner = { pattern: new RegExp(parts.join('|'), 'y'), keywords, ignoreCase: !!def.ignoreCase };
  scanners.set(name, scanner);
  return scanner;
}

/** Appends a token, merging it into the previous one of the same kind so plain text is not one token per character. */
function push(tokens: CodeToken[], text: string, kind?: TokenKind): void {
  const last = tokens[tokens.length - 1];
  if (last && last.kind === kind) last.text += text;
  else tokens.push(kind ? { text, kind } : { text });
}

function scan(code: string, scanner: Scanner): CodeToken[] {
  const tokens: CodeToken[] = [];
  const { pattern } = scanner;
  let pos = 0;
  while (pos < code.length) {
    pattern.lastIndex = pos;
    const found = pattern.exec(code);
    const groups = found?.groups;
    if (!found || !groups || found[0] === '') {
      push(tokens, code[pos] as string);
      pos += 1;
      continue;
    }
    const text = found[0];
    if (groups.comment) push(tokens, text, 'comment');
    else if (groups.string) push(tokens, text, 'string');
    else if (groups.number) push(tokens, text, 'number');
    else
      push(tokens, text, scanner.keywords.has(scanner.ignoreCase ? text.toLowerCase() : text) ? 'keyword' : undefined);
    pos += text.length;
  }
  return tokens;
}

/** Diff colouring is by line, not by token. Each line keeps its newline so the pieces still concatenate to the input. */
function diffKind(line: string): TokenKind | undefined {
  if (/^(?:\+\+\+|---|@@|diff |index )/.test(line)) return 'meta';
  if (line.startsWith('+')) return 'added';
  if (line.startsWith('-')) return 'removed';
  return undefined;
}

function highlightDiff(code: string): CodeToken[] {
  const lines = code.match(/[^\n]*\n|[^\n]+/g) ?? [];
  return lines.map((text) => {
    const kind = diffKind(text);
    return kind ? { text, kind } : { text };
  });
}

/** `code` as tokens in order; their text concatenated is exactly `code`. An unknown or missing language is one plain token. */
export function highlight(code: string, lang?: string): CodeToken[] {
  if (code === '') return [];
  const name = knownLanguage(lang);
  if (!name) return [{ text: code }];
  if (name === 'diff') return highlightDiff(code);
  return scan(code, scannerFor(name, DEFINITIONS[name] as Definition));
}
