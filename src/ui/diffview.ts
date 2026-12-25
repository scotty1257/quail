import chalk from 'chalk';
import { fileLink } from '../links';
import { nameInOneLine, writtenOut } from '../util/text';
import { theme } from './theme';

export interface DiffSummary {
  files: { path: string; added: number; removed: number }[];
  added: number;
  removed: number;
}

/** One line of a unified git patch, classified by where it sits rather than by its first characters alone. */
export type DiffLine =
  | { kind: 'file'; path: string; text: string }
  | { kind: 'meta' | 'hunk' | 'add' | 'del' | 'context' | 'note'; text: string };

type FileLine = Extract<DiffLine, { kind: 'file' }>;

const ESCAPES: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, '\\': 92 };

/**
 * Undo git's C-style path quoting: `"caf\303\251 \"x\".txt"` → `café "x".txt`. Octal escapes are UTF-8 bytes,
 * so they are collected as bytes and decoded together. An unquoted path comes back as it is.
 */
function unquoteGitPath(s: string): string {
  if (s.length < 2 || !s.startsWith('"') || !s.endsWith('"')) return s;
  const bytes: number[] = [];
  const body = s.slice(1, -1);
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (c !== '\\') {
      bytes.push(...Buffer.from(c, 'utf8'));
      continue;
    }
    const oct = /^[0-7]{3}/.exec(body.slice(i + 1));
    if (oct) {
      bytes.push(Number.parseInt(oct[0], 8));
      i += 3;
      continue;
    }
    const next = body[i + 1] ?? '';
    bytes.push(...(next in ESCAPES ? [ESCAPES[next]] : Buffer.from(next, 'utf8')));
    i++;
  }
  return Buffer.from(bytes).toString('utf8');
}

const stripPrefix = (p: string, prefix: string) => (p.startsWith(prefix) ? p.slice(prefix.length) : p);

/**
 * The new-side path from a `diff --git a/X b/Y` line. Git quotes a path only when it holds quotes, backslashes,
 * control or non-ASCII characters, so spaces arrive bare; when both sides name the same file the line splits
 * evenly, which copes with a path that itself contains " b/".
 */
function gitHeaderPath(line: string): string {
  const rest = line.slice('diff --git '.length);
  const quotedFirst = /^"(?:[^"\\]|\\.)*" /.exec(rest);
  if (quotedFirst) return stripPrefix(unquoteGitPath(rest.slice(quotedFirst[0].length)), 'b/');
  const quotedSecond = rest.indexOf(' "b/');
  if (quotedSecond >= 0) return stripPrefix(unquoteGitPath(rest.slice(quotedSecond + 1)), 'b/');
  const half = (rest.length - 1) / 2;
  if (Number.isInteger(half) && rest[half] === ' ' && rest.slice(2, half) === rest.slice(half + 3))
    return rest.slice(half + 3);
  const cut = rest.lastIndexOf(' b/');
  return cut >= 0 ? rest.slice(cut + 3) : stripPrefix(rest, 'a/');
}

/** The path a `+++ ` or `rename to ` header names, or undefined for /dev/null. */
function headerPath(value: string, prefix: string): string | undefined {
  const p = unquoteGitPath(value.replace(/\t$/, ''));
  return p === '/dev/null' ? undefined : stripPrefix(p, prefix);
}

const META =
  /^(index |similarity |dissimilarity |rename |copy |new file mode|deleted file mode|old mode|new mode|Binary files |--- |\+\+\+ )/;

/**
 * Classify every line of a patch. Between `diff --git` and the first `@@` the lines are headers; inside a hunk
 * every line is content, so a removed `---- old` or an added `++++ new` counts as a change, not a file header.
 */
function parseDiff(patch: string): DiffLine[] {
  const out: DiffLine[] = [];
  let file: FileLine | undefined;
  let inHunk = false;
  // git ends its output with a newline; splitting on it would count an empty last line as content.
  for (const text of patch.replace(/\n$/, '').split('\n')) {
    if (text.startsWith('diff --git ')) {
      file = { kind: 'file', path: gitHeaderPath(text), text };
      out.push(file);
      inHunk = false;
    } else if (text.startsWith('@@') && !inHunk) {
      inHunk = Boolean(file);
      out.push({ kind: 'hunk', text });
    } else if (file && !inHunk && META.test(text)) {
      if (text.startsWith('+++ ')) file.path = headerPath(text.slice(4), 'b/') ?? file.path;
      else if (text.startsWith('rename to ')) file.path = headerPath(text.slice(10), '') ?? file.path;
      out.push({ kind: 'meta', text });
    } else out.push({ kind: contentKind(text), text });
  }
  return out;
}

function contentKind(text: string): Exclude<DiffLine['kind'], 'file' | 'meta'> {
  if (text.startsWith('@@')) return 'hunk';
  if (text.startsWith('+')) return 'add';
  if (text.startsWith('-')) return 'del';
  if (text.startsWith('\\')) return 'note';
  return 'context';
}

/** Files and +/− line counts in a unified git patch. */
export function summarizeDiff(patch: string): DiffSummary {
  const lines = parseDiff(patch);
  const files: DiffSummary['files'] = [];
  let cur: DiffSummary['files'][number] | undefined;
  for (const line of lines) {
    if (line.kind === 'file') files.push((cur = { path: line.path, added: 0, removed: 0 }));
    else if (cur && line.kind === 'add') cur.added++;
    else if (cur && line.kind === 'del') cur.removed++;
  }
  // A `+++` or `rename to` header may refine a path after its entry was made, so read the final values.
  const heads = lines.filter((l): l is FileLine => l.kind === 'file');
  files.forEach((f, i) => {
    f.path = heads[i].path;
  });
  return { files, added: files.reduce((n, f) => n + f.added, 0), removed: files.reduce((n, f) => n + f.removed, 0) };
}

/**
 * A line of a patch, or a path in it, as it is shown: what can't be seen is written out, as on the card that asks
 * before a change is made, so it neither acts on the terminal nor goes unseen. A CRLF file's lines are shown with LF.
 */
const shownLine = (text: string) => writtenOut(text.replace(/\r$/, ''), { prose: true });

/** A patch coloured for the terminal: a per-file summary, then hunks, cut at `maxLines`. */
export function renderDiff(patch: string, maxLines = 400, cwd?: string): string {
  const sum = summarizeDiff(patch);
  if (!sum.files.length) return chalk.hex(theme.muted)('No changes.');
  const green = chalk.hex(theme.ok);
  const red = chalk.hex(theme.err);
  const faint = chalk.hex(theme.faint);
  const out: string[] = [
    chalk.bold.hex(theme.cream)(`${sum.files.length} file${sum.files.length === 1 ? '' : 's'} changed `) +
      green(`+${sum.added}`) +
      ' ' +
      red(`−${sum.removed}`),
    ...sum.files.map(
      (f) => `  ${fileLink(f.path, nameInOneLine(f.path), cwd)} ${green(`+${f.added}`)} ${red(`−${f.removed}`)}`,
    ),
    '',
  ];
  // Drop git's plumbing lines; the file header says enough.
  const body = parseDiff(patch).filter((l) => l.kind !== 'meta');
  let shown = 0;
  for (const line of body) {
    if (shown >= maxLines) break;
    const text = shownLine(line.text);
    let styled: string;
    if (line.kind === 'file')
      styled =
        (shown ? '\n' : '') + chalk.bold.hex(theme.accent)(`▍ ${fileLink(line.path, nameInOneLine(line.path), cwd)}`);
    else if (line.kind === 'hunk')
      styled = faint(text.replace(/^(@@[^@]*@@)(.*)$/, '$1') + chalk.hex(theme.muted)(text.replace(/^@@[^@]*@@/, '')));
    else if (line.kind === 'add') styled = green(text);
    else if (line.kind === 'del') styled = red(text);
    else if (line.kind === 'note') styled = faint(text);
    else styled = text;
    out.push(styled);
    shown++;
  }
  const rest = body.length - shown;
  if (rest > 0) out.push(faint(`… ${rest} more ${rest === 1 ? 'line' : 'lines'} (git diff shows them all)`));
  return out.join('\n');
}
