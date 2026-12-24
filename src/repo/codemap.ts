import { statSync } from 'node:fs';
import { extname, join } from 'node:path';
import { readPlainFileSync } from '../util/plainfile';

/**
 * A compact "code map": top-level symbols per file, extracted with per-language regexes.
 * Not a parser — just enough for a small model to know where things live without reading everything.
 */
type Lang = { exts: string[]; patterns: RegExp[] };

const LANGS: Lang[] = [
  {
    exts: ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts'],
    patterns: [
      /^export\s+(?:default\s+)?(?:async\s+)?function\*?\s+([A-Za-z_$][\w$]*)/,
      /^(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/,
      /^(?:export\s+)?(?:declare\s+)?(?:interface|type|enum)\s+([A-Za-z_$][\w$]*)/,
      /^export\s+(?:const|let|var)\s+([A-Za-z_$][\w$]*)/,
      /^(?:async\s+)?function\*?\s+([A-Za-z_$][\w$]*)/,
      /^\s{2}(?:public\s+|private\s+|protected\s+|static\s+|async\s+|readonly\s+|get\s+|set\s+)*([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\([^)]*\)\s*[:{]/,
    ],
  },
  {
    exts: ['.py'],
    patterns: [/^(?:async\s+)?def\s+(\w+)/, /^class\s+(\w+)/, /^\s{4}(?:async\s+)?def\s+(\w+)/],
  },
  { exts: ['.go'], patterns: [/^func\s+(?:\([^)]*\)\s*)?(\w+)/, /^type\s+(\w+)/] },
  {
    exts: ['.rs'],
    patterns: [
      /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+(\w+)/,
      /^(?:pub\s+)?(?:struct|enum|trait|type|mod)\s+(\w+)/,
      /^impl(?:<[^>]*>)?\s+(?:[\w:<>]+\s+for\s+)?([\w:<>]+)/,
    ],
  },
  {
    exts: ['.java', '.kt', '.cs', '.swift', '.scala'],
    patterns: [
      /^\s*(?:public|private|protected|internal|open|final|abstract|static|sealed|data|\s)*(?:class|interface|enum|struct|record|object|protocol)\s+(\w+)/,
      /^\s{2,4}(?:public|private|protected|internal|override|static|final|async|\s)*(?:func|fun|def)\s+(\w+)/,
      /^\s{2,4}(?:public|private|protected|internal|static|final|override|async|virtual|\s)+[\w<>[\],?]+\s+(\w+)\s*\(/,
    ],
  },
  { exts: ['.rb'], patterns: [/^\s*(?:class|module)\s+([\w:]+)/, /^\s*def\s+(?:self\.)?(\w+[?!=]?)/] },
  {
    exts: ['.php'],
    patterns: [
      /^\s*(?:abstract\s+|final\s+)?(?:class|interface|trait)\s+(\w+)/,
      /^\s*(?:public|private|protected|static|\s)*function\s+(\w+)/,
    ],
  },
  {
    exts: ['.c', '.h', '.cpp', '.hpp', '.cc', '.m', '.mm'],
    patterns: [
      /^(?:static\s+|inline\s+|extern\s+)*[\w:*&<>\s]+?\b(\w+)\s*\([^;]*$/,
      /^(?:typedef\s+)?(?:struct|class|enum|union)\s+(\w+)/,
    ],
  },
  { exts: ['.lua'], patterns: [/^(?:local\s+)?function\s+([\w.:]+)/] },
  { exts: ['.sh', '.bash', '.zsh'], patterns: [/^(?:function\s+)?([\w-]+)\s*\(\)\s*\{/] },
];

const byExt = new Map<string, Lang>();
for (const l of LANGS) for (const e of l.exts) byExt.set(e, l);

const SKIP_NAMES = new Set([
  'if',
  'for',
  'while',
  'switch',
  'catch',
  'return',
  'constructor',
  'function',
  'else',
  'do',
  'try',
  'new',
  'await',
]);

export function symbolsOf(file: string, text: string): string[] {
  const lang = byExt.get(extname(file).toLowerCase());
  if (!lang) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  let inBlockComment = false;
  for (const line of text.split('\n')) {
    if (line.length > 300) continue;
    const t = line.trim();
    if (inBlockComment) {
      if (t.includes('*/')) inBlockComment = false;
      continue;
    }
    if (t.startsWith('/*') && !t.includes('*/')) {
      inBlockComment = true;
      continue;
    }
    if (t.startsWith('//') || t.startsWith('#') || t.startsWith('*')) {
      if (!t.startsWith('#') || !/^#\s*(define|include)/.test(t)) continue;
    }
    for (const re of lang.patterns) {
      const m = line.match(re);
      const name = m?.[1];
      if (name && !SKIP_NAMES.has(name) && !seen.has(name)) {
        seen.add(name);
        out.push(/^\s/.test(line) ? `.${name}` : name);
        break;
      }
    }
    if (out.length >= 40) break;
  }
  return out;
}

/** The most source files a map is built from: each is read and parsed while everything else waits. */
export const MAX_MAPPED_FILES = 3000;

/**
 * Build the map for a list of files, within a character budget. Source files closest to the root first; those past
 * MAX_MAPPED_FILES are not read, and count as not shown.
 */
export function codeMap(cwd: string, files: string[], budget = 6000): string {
  const sources = files
    .filter(
      (f) =>
        byExt.has(extname(f).toLowerCase()) &&
        !/(^|\/)(test|tests|__tests__|spec|vendor|fixtures?)\//.test(f) &&
        !/\.(min|d)\.\w+$/.test(f),
    )
    .sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b));
  const lines: string[] = [];
  let used = 0;
  let skipped = Math.max(0, sources.length - MAX_MAPPED_FILES);
  for (const f of sources.slice(0, MAX_MAPPED_FILES)) {
    let text: string;
    try {
      const p = join(cwd, f);
      if (statSync(p).size > 400_000) continue;
      text = readPlainFileSync(p).toString('utf8');
    } catch {
      continue;
    }
    const syms = symbolsOf(f, text);
    if (!syms.length) continue;
    const line = `${f}: ${syms.join(', ')}`;
    if (used + line.length > budget) {
      skipped++;
      continue;
    }
    lines.push(line);
    used += line.length + 1;
  }
  if (skipped) lines.push(`… ${skipped} more files not shown (use grep)`);
  return lines.join('\n');
}
