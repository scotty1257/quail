import { execFile } from 'node:child_process';
import { lstat, readdir, readFile, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import { realRoot, realTarget, resolvePath, within } from '../pathutil';
import { notFoundHint } from './nearfiles';
import { defineTool, truncate } from './registry';
import { displayPath, runsLaterReason, searchSecretReason, secretPathReason } from './sensitive';

export { displayPath, secretPathReason };

const run = promisify(execFile);

/** Label-friendly path relative to where quail was started. */
export const rel = (p: string) => displayPath(process.cwd(), resolvePath(process.cwd(), p));

/**
 * True when `abs` is inside the project after following symlinks, so a committed link like `docs -> ~/.ssh` counts as
 * outside. Fails closed: a path that can't be resolved is not inside.
 */
export function isInside(cwd: string, abs: string): boolean {
  const real = realTarget(abs);
  return real !== undefined && within(realRoot(cwd), real);
}

/**
 * Why a write to `abs` needs a human even in auto mode, or undefined for an ordinary file in the project. It asks when
 * the write lands outside the project (also through a symlink), when the file runs later outside the sandbox (git
 * hooks and config, `.quail/`, `.envrc`, `.husky/`), or when it is a secret location. Decided on the real path that
 * the edit tools then write to, so the check and the write can't disagree.
 */
export function writeAskReason(cwd: string, abs: string): string | undefined {
  const shown = displayPath(cwd, abs);
  const real = realTarget(abs);
  if (real === undefined)
    return `quail can't tell where ${shown} leads (a symlink loop or a folder it can't read), so it may be outside the project`;
  const root = realRoot(cwd);
  if (!within(root, real))
    return within(resolve(cwd), abs)
      ? `writes outside the project: ${shown} leads to ${displayPath(root, real)} through a symlink`
      : `writes outside the project (${shown})`;
  return runsLaterReason(relative(root, real)) ?? secretPathReason(abs, cwd);
}

/**
 * Why a list_dir glob needs a human: it climbs out of the folder being listed (`../../.ssh/*`, `{..,src}/*`, an
 * absolute path), so checking `path` alone says nothing about where it reads; or the folder its fixed part names is a
 * secret one (`.ssh/*` listed from `~`); or that folder holds a secret one a glob could match (`.s*h/*`, `{.ssh,x}/*`
 * or `**` from `~`), which is the check grep makes.
 */
function patternAskReason(root: string, pattern: string, cwd: string): string | undefined {
  const shown = displayPath(cwd, root);
  if (pattern.includes('..') || isAbsolute(pattern) || pattern.startsWith('~'))
    return `the pattern ${pattern} reaches outside ${shown}`;
  // The part before the first glob character is a fixed folder; everything after stays below it.
  const parts = pattern.split('/').filter(Boolean);
  const firstGlob = parts.findIndex((p) => /[*?[\]{}()!+@]/.test(p));
  const base = join(root, ...(firstGlob < 0 ? parts : parts.slice(0, firstGlob)));
  return firstGlob < 0 ? secretPathReason(base, cwd) : searchSecretReason(base, cwd);
}

/** How many matches a list_dir pattern shows before it says it stopped. */
const LIST_MATCH_CAP = 300;

const IGNORED = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  '.next',
  '.venv',
  'venv',
  '__pycache__',
  '.cache',
  'target',
  '.DS_Store',
]);

/** The largest unchanged range read_file sends again instead of pointing back to the earlier copy (both must hold). */
const REREAD_MAX_LINES = 200;
const REREAD_MAX_CHARS = 8000;

/** How many lines read_file returns when the call gives no limit. */
const READ_LIMIT = 400;

/** How many lines above a `path:line` location read_file starts, so the named line sits near the top of the output. */
const LINES_ABOVE = 10;

/**
 * Turns a `path:line` or `path:line:column` location, as grep, compiler errors and tracebacks print it, into the file
 * and an offset LINES_ABOVE lines before the line. An explicit offset wins, and a Windows drive path (`C:\x`) has no
 * line suffix, so it is left alone. Pure, so the admission step can run it before the permission checks.
 */
export function splitLineSuffix<A extends { path: string; offset?: number }>(args: A): A {
  if (args.offset !== undefined) return args;
  const m = /^(.+?):(\d+)(?::\d+)?$/.exec(args.path);
  if (!m) return args;
  const split = { ...args, path: m[1], offset: Math.max(1, Number(m[2]) - LINES_ABOVE) };
  namedLine.set(split, Number(m[2]));
  return split;
}

/**
 * The line a `path:line` location named, by the arguments splitLineSuffix made from it. read_file's "nothing at line
 * N" then names that line, not the offset ten above it. Kept beside the arguments, not in them: hooks, telemetry and
 * the repeated-call guard see only what the schema declares. Arguments copied on the way lose it, and the message
 * falls back to the offset.
 */
const namedLine = new WeakMap<object, number>();

export const readFileTool = defineTool({
  name: 'read_file',
  description: 'Read a text file. Returns numbered lines. Use offset/limit for big files.',
  schema: z.object({
    path: z.string().describe('File path, relative to the working directory'),
    offset: z.number().optional().describe('First line to read (1-based)'),
    limit: z.number().optional().describe('Max lines to read (default 400)'),
  }),
  risk: 'safe',
  outputHint: 'call read_file again with offset and limit for the omitted lines (line numbers are in the output).',
  fixArgs: splitLineSuffix,
  label: (a) => rel(a.path),
  alwaysAsk: (a, ctx) => secretPathReason(resolvePath(ctx.cwd, a.path), ctx.cwd),
  async run(args, ctx) {
    const { path, offset = 1, limit = READ_LIMIT } = args;
    const abs = resolvePath(ctx.cwd, path);
    const info = await stat(abs).catch(() => undefined);
    if (!info)
      return { output: `File not found: ${path}.${notFoundHint(path, ctx)}`, isError: true, summary: 'not found' };
    if (info.isDirectory())
      return { output: `${path} is a directory — use list_dir.`, isError: true, summary: 'is a directory' };
    if (info.size > 5_000_000) return { output: `File too large (${info.size} bytes).`, isError: true };
    const text = await readFile(abs, 'utf8');
    if (text.includes('\u0000')) return { output: 'Binary file; not shown.', isError: true, summary: 'binary' };
    // A file's final newline ends its last line; it doesn't start an empty one (that would count as line N+1).
    const lines = text.endsWith('\n') ? text.slice(0, -1).split('\n') : text.split('\n');
    // A range with no lines in it gets a sentence, never an empty result: a small model paging past the end (or
    // re-reading its old range after an edit shortened the file) can't tell an empty answer from a failed read.
    if (text === '') return { output: `${path} is empty.`, summary: 'empty' };
    const start = Math.max(1, Math.floor(offset));
    if (start > lines.length) {
      const length = `${lines.length} line${lines.length === 1 ? '' : 's'}`;
      return {
        output: `${path} has ${length}, so there is nothing at line ${namedLine.get(args) ?? start}. Read it from an earlier offset.`,
        summary: 'past the end',
      };
    }
    // A limit below 1 would read nothing, which no call means: it counts as left out.
    const count = limit >= 1 ? Math.floor(limit) : READ_LIMIT;
    const slice = lines.slice(start - 1, start - 1 + count);
    const width = String(start + slice.length).length;
    const body = slice.map((l, i) => `${String(start + i).padStart(width)}│${l}`).join('\n');
    const more =
      start - 1 + slice.length < lines.length
        ? `\n… ${lines.length - (start - 1 + slice.length)} more lines (use offset)`
        : '';
    const output = truncate(body + more, 30000);
    if (ctx.inContext?.('read_file', output)) {
      // Small models lose track of what's above them: refusing a short re-read stalled them in the live bench, so a
      // small range comes back again. Only a large one, which would cost real context, points back to the copy above.
      if (slice.length <= REREAD_MAX_LINES && output.length <= REREAD_MAX_CHARS)
        return { output: `(unchanged since you last read it)\n${output}`, summary: `${slice.length} lines, unchanged` };
      return {
        output: `${path} (lines ${start}-${start + slice.length - 1}) is unchanged since you last read it — that output is already above in this conversation. Use it; don't read this file again unless you edit it.`,
        summary: 'already read',
      };
    }
    return { output, summary: `${slice.length} lines` };
  },
});

export const listDirTool = defineTool({
  name: 'list_dir',
  description:
    'List files in a directory (recursively up to depth). Optional glob pattern like "**/*.ts" to find files.',
  schema: z.object({
    path: z.string().optional().describe('Directory (default ".")'),
    pattern: z.string().optional().describe('Glob filter, e.g. "**/*.py"'),
    depth: z.number().optional().describe('Recursion depth (default 2)'),
  }),
  risk: 'safe',
  label: (a) => [rel(a.path ?? '.'), a.pattern].filter(Boolean).join(' '),
  alwaysAsk: (a, ctx) => {
    const root = resolvePath(ctx.cwd, a.path ?? '.');
    return secretPathReason(root, ctx.cwd) ?? (a.pattern ? patternAskReason(root, a.pattern, ctx.cwd) : undefined);
  },
  async run({ path = '.', pattern, depth = 2 }, ctx) {
    const root = resolvePath(ctx.cwd, path);
    const blocked = blockedFiles(ctx, 'list_dir');
    if (pattern) {
      const { glob } = await import('node:fs/promises');
      const out: string[] = [];
      // Node's glob follows a symlink that a segment names literally (`{docs,x}/*`, `doc[s]/*`), so a link inside
      // the folder can lead the listing anywhere. Matches that really live outside the folder are left out.
      const realBase = realTarget(root);
      let outside = 0;
      for await (const f of glob(pattern, {
        cwd: root,
        exclude: (n: string | { name: string }) => IGNORED.has(typeof n === 'string' ? n.split('/').pop()! : n.name),
      })) {
        const real = realTarget(join(root, f));
        if (!realBase || !real || !within(realBase, real)) {
          outside++;
          continue;
        }
        if (blocked.test(join(root, f))) continue;
        out.push(f);
        // One past the cap, so a listing with exactly 300 matches isn't reported as cut short.
        if (out.length > LIST_MATCH_CAP) break;
      }
      const capped = out.length > LIST_MATCH_CAP;
      if (capped) out.length = LIST_MATCH_CAP;
      const note =
        (outside
          ? `\n(${outside} matches left out: they lead outside ${displayPath(ctx.cwd, root)} through a symlink. List the link's target with path to see them.)`
          : '') +
        (capped ? `\n(stopped at ${LIST_MATCH_CAP}; narrow the pattern)` : '') +
        blocked.note();
      return { output: (out.sort().join('\n') || 'No matches.') + note, summary: `${out.length} matches` };
    }
    const lines: string[] = [];
    let count = 0;
    async function walk(dir: string, d: number, indent: string) {
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch (e) {
        lines.push(`${indent}(unreadable: ${(e as Error).message})`);
        return;
      }
      entries.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
      for (const e of entries) {
        if (count >= 400) return;
        if (IGNORED.has(e.name)) continue;
        if (!e.isDirectory() && blocked.test(join(dir, e.name))) continue;
        count++;
        lines.push(`${indent}${e.name}${e.isDirectory() ? '/' : ''}`);
        if (e.isDirectory() && d > 1) await walk(join(dir, e.name), d - 1, indent + '  ');
      }
    }
    await walk(root, depth, '');
    if (count >= 400) lines.push('… (truncated)');
    return { output: (lines.join('\n') || '(empty)') + blocked.note(), summary: `${count} entries` };
  },
});

export const grepTool = defineTool({
  name: 'grep',
  description: 'Search file contents with a regex. Returns file:line:text matches.',
  schema: z.object({
    pattern: z.string().describe('Regular expression'),
    path: z.string().optional().describe('File or directory to search (default ".")'),
    glob: z.string().optional().describe('Only files matching this glob, e.g. "*.ts"'),
  }),
  outputHint: 'narrow the pattern, or restrict it with path or glob — or read the saved file.',
  risk: 'safe',
  label: (a) => `"${a.pattern}"${a.path ? ` in ${rel(a.path)}` : ''}`,
  // A glob like "**" reaches hidden folders, so searching a folder that holds ~/.ssh asks too.
  alwaysAsk: (a, ctx) => searchSecretReason(resolvePath(ctx.cwd, a.path ?? '.'), ctx.cwd),
  async run({ pattern, path = '.', glob }, ctx) {
    const target = resolvePath(ctx.cwd, path);
    const blocked = blockedFiles(ctx);
    const args = ['--json', '-m', '50'];
    if (glob) args.push(`--glob=${glob}`);
    const search = (flags: string[]) =>
      searchWithRg([...args, ...flags, '--regexp', pattern, '--', target], target, ctx, blocked);
    // A model often guesses the case of an identifier ("userid" for "userId"). When nothing matches, try once more
    // ignoring case, so a wrong guess finds the code instead of reading as "it doesn't exist".
    const withCaseRetry = async (flags: string[]) => {
      const r = await search(flags);
      if (r.summary !== 'no matches' || !hasCasedLetters(pattern)) return r;
      const loose = await search([...flags, '--ignore-case']);
      return loose.summary === 'no matches' ? r : { ...loose, output: `${CASE_NOTE}\n${loose.output}` };
    };
    try {
      return await withCaseRetry([]);
    } catch (e) {
      const err = e as RgError;
      if (err.code === 'ENOENT') return grepFallback(pattern, target, ctx.cwd, blocked);
      if (!isRegexParseError(err)) return rgFailure(err);
      // "foo(" isn't a regex, but the model most likely meant the text. Search it as plain text and say so.
      return withCaseRetry(['--fixed-strings']).then(
        (r) => ({ ...r, output: `${PLAIN_TEXT_NOTE}\n${r.output}` }),
        rgFailure,
      );
    }
  },
});

/** Put on the first line of a search that was run as plain text because the pattern isn't a valid regex. */
const PLAIN_TEXT_NOTE = "Searched as plain text: the pattern isn't a valid regex.";

/** Put on the first line of a search that found matches only once the case of the pattern was ignored. */
const CASE_NOTE = 'No matches with that exact case. Matches ignoring case:';

/** A pattern with no letters that change case (like "(\\d+)") gives the same result ignoring case, so it isn't retried. */
const hasCasedLetters = (pattern: string) => pattern.toLowerCase() !== pattern.toUpperCase();

type RgError = { code?: number | string; stderr?: string };

/** rg exits 2 with "regex parse error" for a pattern it can't compile. Any other failure is returned as it is. */
const isRegexParseError = (err: RgError) => err.code === 2 && /regex parse error/.test(err.stderr ?? '');

const rgFailure = (e: unknown) => ({ output: (e as RgError).stderr || String(e), isError: true });

/**
 * Runs rg with `args` and formats its matches as file:line:text, leaving out files the deny or ask rules cover. The
 * first search and the plain-text retry both come through here, so their filtering can't differ. Rejects when rg fails
 * (exit 1 means no matches, not a failure).
 */
async function searchWithRg(
  args: string[],
  target: string,
  ctx: { cwd: string; signal: AbortSignal },
  blocked: ReturnType<typeof blockedFiles>,
) {
  // --regexp and "--": a pattern like "--watch" is searched for, never read as one of rg's flags (--pre runs programs).
  // --json gives each match's file name as its own field, so no name (a colon or newline in it) can pose as another.
  // (--max-columns doesn't apply to --json, so rgMatches cuts each line to 300 characters.)
  const { stdout, unreadable } = await run('rg', args, {
    cwd: ctx.cwd,
    maxBuffer: 10_000_000,
    signal: ctx.signal,
  }).then(
    (r) => ({ stdout: r.stdout, unreadable: [] as string[] }),
    (e: RgError & { stdout?: string }) => {
      if (e.code === 1) return { stdout: '', unreadable: [] as string[] };
      const paths = unreadablePaths(e.stderr ?? '');
      if (e.code === 2 && paths) return { stdout: e.stdout ?? '', unreadable: paths };
      throw e;
    },
  );
  const lines: string[] = [];
  for (const m of rgMatches(stdout)) {
    if (blocked.test(resolve(ctx.cwd, m.file))) continue;
    // One file searched on its own: show only line numbers, as rg does.
    const shown = m.file.startsWith(`${ctx.cwd}/`) ? m.file.slice(ctx.cwd.length + 1) : m.file;
    const prefix = m.file === target ? '' : `${shown.replace(/\n/g, '\\n')}:`;
    lines.push(`${prefix}${m.line}:${m.text}`);
  }
  // A file the deny or ask rules cover is left out of the note too, so its name doesn't leak.
  const skipped = unreadableNote(
    unreadable
      .map((p) => resolve(ctx.cwd, p)) // rg prints paths as it reached them; the rules need absolute ones
      .filter((p) => !blocked.test(p))
      .map((p) => shownPath(ctx.cwd, p)),
  );
  if (!lines.length) return { output: `No matches.\n${HIDDEN_NOTE}${skipped}${blocked.note()}`, summary: 'no matches' };
  return {
    output: truncate(lines.slice(0, 200).join('\n'), 15000) + skipped + blocked.note(),
    summary: `${lines.length} matches`,
  };
}

/**
 * Put on a search that found nothing: rg skips hidden folders and .gitignore'd files unless they are the path given, so
 * "No matches." alone reads as proof the text isn't in the project.
 */
const HIDDEN_NOTE = "Hidden folders and .gitignore'd files were skipped; give their path to search them.";

/**
 * The files rg could not read, from its stderr, or undefined when stderr holds any other error. rg exits 2 both for a
 * file it can't open (permission denied) and for a bad pattern or path. Only the first is a partial result, so any
 * other error line makes the failure stand.
 */
function unreadablePaths(stderr: string): string[] | undefined {
  const lines = stderr.split('\n').filter((l) => l.trim() !== '');
  const paths: string[] = [];
  for (const line of lines) {
    const m = /^rg: (.+): Permission denied \(os error 13\)$/.exec(line);
    if (!m) return undefined;
    paths.push(m[1]);
  }
  return paths.length ? paths : undefined;
}

/** A path relative to the project when it is inside it, as the match lines show it. */
const shownPath = (cwd: string, abs: string) => (abs.startsWith(`${cwd}/`) ? abs.slice(cwd.length + 1) : abs);

/** Names up to five unreadable files, so a folder full of them doesn't flood the reply. Empty when there are none. */
function unreadableNote(names: string[]): string {
  if (!names.length) return '';
  const shown = names.slice(0, 5).join(', ');
  const more = names.length > 5 ? `, and ${names.length - 5} more` : '';
  return `\n(couldn't read: ${shown}${more})`;
}

/** rg's text or bytes field (`{"text": …}` or `{"bytes": base64}` for names and lines that aren't UTF-8). */
const rgText = (v: { text?: string; bytes?: string } | undefined) =>
  v?.text ?? (v?.bytes ? Buffer.from(v.bytes, 'base64').toString() : '');

/** The matches in `rg --json` output: file, line number and the line (without its newline, at most 300 columns). */
function rgMatches(stdout: string): { file: string; line: number; text: string }[] {
  const out: { file: string; line: number; text: string }[] = [];
  for (const raw of stdout.split('\n')) {
    if (!raw.startsWith('{"type":"match"')) continue;
    try {
      const { data } = JSON.parse(raw) as {
        data: {
          path?: { text?: string; bytes?: string };
          lines?: { text?: string; bytes?: string };
          line_number?: number;
        };
      };
      out.push({
        file: rgText(data.path),
        line: data.line_number ?? 0,
        text: rgText(data.lines)
          .replace(/\r?\n$/, '')
          .slice(0, 300),
      });
    } catch {}
  }
  return out;
}

/**
 * Files a search must leave out because deny or ask rules cover them (ctx.readBlocked), remembered per file, and the
 * note that says how many were left out and how to see one.
 */
export function blockedFiles(ctx: { readBlocked?: (tool: string, abs: string) => boolean }, tool = 'grep') {
  const seen = new Map<string, boolean>();
  return {
    test(abs: string): boolean {
      if (!ctx.readBlocked) return false;
      let hit = seen.get(abs);
      if (hit === undefined) {
        hit = ctx.readBlocked(tool, abs);
        seen.set(abs, hit);
      }
      return hit;
    },
    note(): string {
      const n = [...seen.values()].filter(Boolean).length;
      if (!n) return '';
      return `\n(${n} file${n === 1 ? '' : 's'} left out: the user's deny or ask permission rules cover ${n === 1 ? 'it' : 'them'}. Use read_file on a file to be asked about it.)`;
    },
  };
}

/**
 * The RegExp a grep pattern searches with. A pattern that isn't a valid JS regex (like "foo(") is escaped and searched as
 * plain text; `literal` is true then, and the output gets the plain-text note. Exported for the tests.
 */
export function literalPattern(pattern: string): { re: RegExp; literal: boolean } {
  try {
    return { re: new RegExp(pattern), literal: false };
  } catch {
    return { re: new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), literal: true };
  }
}

async function grepFallback(pattern: string, target: string, cwd: string, blocked = blockedFiles({})) {
  const { re, literal } = literalPattern(pattern);
  // Like rg, follow a symlink given as the target but not ones found inside it (a link could lead to ~/.ssh).
  async function findHits(search: RegExp) {
    const hits: string[] = [];
    async function walk(p: string, top = false) {
      if (hits.length >= 200) return;
      const s = await (top ? stat(p) : lstat(p)).catch(() => undefined);
      if (!s || s.isSymbolicLink()) return;
      if (s.isDirectory()) {
        for (const e of await readdir(p)) if (!IGNORED.has(e)) await walk(join(p, e));
      } else if (s.size < 2_000_000 && !blocked.test(p)) {
        const text = await readFile(p, 'utf8').catch(() => '');
        for (const [i, l] of text.split('\n').entries())
          if (search.test(l) && hits.length < 200) hits.push(`${relative(cwd, p)}:${i + 1}:${l.slice(0, 300)}`);
      }
    }
    await walk(target, true);
    return hits;
  }
  const exact = await findHits(re);
  // Same retry as the rg path: only when nothing matched, and only if the pattern has letters whose case can change.
  const loose = exact.length || !hasCasedLetters(pattern) ? [] : await findHits(new RegExp(re.source, 'i'));
  const hits = exact.length ? exact : loose;
  const notes = (literal ? `${PLAIN_TEXT_NOTE}\n` : '') + (loose.length ? `${CASE_NOTE}\n` : '');
  return { output: notes + (hits.join('\n') || 'No matches.') + blocked.note(), summary: `${hits.length} matches` };
}
