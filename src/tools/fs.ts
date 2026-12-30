import { spawn } from 'node:child_process';
import { constants, existsSync } from 'node:fs';
import { access, lstat, readdir, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { z } from 'zod';
import { FILE_TEXT } from '../autonomy/label';
import {
  buildMatchesCard,
  CARD_MAX_DESCRIPTION,
  CARD_MAX_HITS,
  type MatchFile,
  type MatchHit,
} from '../interaction/card';
import { moneyScratchDir } from '../paths';
import { realRoot, realTarget, resolvePath, within } from '../pathutil';
import { trustedProgram } from '../sandbox';
import { countOf } from '../util/count';
import { decodeText, type LineRange, linesIn, linesInFile } from '../util/filetext';
import { bytes } from '../util/format';
import { readPlainFile, specialFileNote, specialKind } from '../util/plainfile';
import { headText, splitsPair } from '../util/text';
import { globProblem, matchesGlobs, patternMeant, rgGlobs, splitGlobs, writtenOut } from './globs';
import { notFoundHint } from './nearfiles';
import { documentAnswer, openForReading } from './readdocument';
import { defineTool, givenNumber, type ToolContext, type ToolResult, traitsFor, truncate } from './registry';
import {
  displayPath,
  quailWriteReason,
  runsLaterReason,
  searchSecretReason,
  secretPathReason,
  secretsIn,
} from './sensitive';

export { displayPath, secretPathReason };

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
 * hooks and config, `.quail/`, `.envrc`, `.husky/`), when it is quail's settings or checkpoints, or when it is a secret
 * location. Decided on the real path that the edit tools then write to, so the check and the write can't disagree.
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
  return runsLaterReason(relative(root, real)) ?? quailWriteReason(real, cwd) ?? secretPathReason(abs, cwd);
}

/**
 * The globs in a list_dir pattern, and each one they stand for without braces; undefined when those are too many to
 * check. Node's glob reads a backslash as a slash on every system, so `.config\gh/*` is taken both ways.
 */
function globsIn(pattern: string): { globs: string[]; choices: string[] } | undefined {
  const globs = [...new Set(splitGlobs(pattern).flatMap((g) => [g.replaceAll('\\', '/'), g]))];
  const choices = globs.map(writtenOut);
  return choices.every((c) => c !== undefined) ? { globs, choices: [...new Set(choices.flat())] } : undefined;
}

/**
 * Why a list_dir pattern needs a human: any glob in it does, or any choice in its braces (`{/etc,src}/*`). Secret
 * folders come first, and all of them are named: after a yes, what is in them is listed (isUnaskedSecret).
 */
function patternAskReason(root: string, pattern: string, cwd: string): string | undefined {
  const all = globsIn(pattern);
  if (!all) return `the pattern ${pattern} stands for too many others to check where they lead`;
  const [globs, choices] = [all.globs, all.choices].map((list) => list.map((g) => lookOf(root, g, cwd)));
  const secrets = new Set(choices.flatMap((l) => l.secret ?? []));
  if (secrets.size) return [...secrets].join('; ');
  const looks = [...globs, ...choices];
  return looks.find((l) => l.secret)?.secret ?? looks.find((l) => l.outside)?.outside;
}

/**
 * Tells whether a match of a list_dir pattern (its path and real path) is in a secret folder that the question about the
 * call wasn't about. A glob can be written in ways that question doesn't recognise ("[.-.]" is a dot too).
 */
function isUnaskedSecret(root: string, pattern: string, cwd: string): (at: string, real: string) => boolean {
  const looks = (globsIn(pattern)?.choices ?? []).map((g) => lookOf(root, g, cwd));
  const asked = looks.filter((l) => l.secret).map((l) => l.folder);
  if (secretPathReason(root, cwd)) asked.push(root);
  const folders = asked.flatMap((f) => [f, realTarget(f) ?? f]);
  const isSecret = secretsIn('/', cwd); // from the top, so that every secret location counts
  const known = new Map<string, boolean>(); // by folder, since one can hold thousands of matches
  return (at, real) => {
    const folder = dirname(at);
    if (!known.has(folder)) {
      const leadsTo = realTarget(folder);
      known.set(folder, leadsTo === undefined || isSecret(leadsTo));
    }
    return known.get(folder)! && !folders.some((f) => within(f, at) || within(f, real));
  };
}

/**
 * The folder that the fixed part of a list_dir glob names, and why listing it needs a human. `secret`: that folder is
 * a secret one (`.ssh/*` listed from `~`), or it holds one that the glob could match (`.s*h/*`, `{.ssh,x}/*` or `**`
 * from `~`), which is the check grep makes. `outside`: the glob climbs out of the folder being listed (`../../x/*`,
 * `{..,src}/*`, an absolute path), so checking `path` alone says nothing about where it reads.
 */
function lookOf(root: string, glob: string, cwd: string): { folder: string; secret?: string; outside?: string } {
  const pattern = glob.replace(/\[(.)\]|\\(.)/g, '$1$2'); // "[.]" and "\." are ways to write a plain dot
  const parts = pattern.split('/').filter(Boolean);
  // The part before the first glob character is a fixed folder; everything after stays below it.
  const firstGlob = parts.findIndex((p) => /[*?[\]{}()!+@]/.test(p));
  const folder = join(isAbsolute(pattern) ? '/' : root, ...(firstGlob < 0 ? parts : parts.slice(0, firstGlob)));
  const isOutside = pattern.includes('..') || isAbsolute(pattern) || pattern.startsWith('~');
  return {
    folder,
    secret: firstGlob < 0 ? secretPathReason(folder, cwd) : searchSecretReason(folder, cwd),
    outside: isOutside ? `the pattern ${pattern} reaches outside ${displayPath(cwd, root)}` : undefined,
  };
}

/** Says that a listing leaves out `n` names because the folder they are in is a secret one, or '' for none. */
const secretNote = (n: number, one: string, many: string) =>
  n
    ? `\n(${countOf(n, one, many)} left out: in a folder that holds secrets. Give that folder as path to ask for it.)`
    : '';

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
export const READ_LIMIT = 400;

/** The most characters read_file returns. */
export const READ_MAX_CHARS = 30_000;

/** The biggest file read_file loads whole. Of a bigger one it reads only up to the lines asked for. */
const LOADED_MAX_BYTES = 5_000_000;

/** What read_file keeps free, of READ_MAX_CHARS, for the note after the lines of a file it didn't read to the end. */
const NOTE_CHARS = 200;

/** Lines of the text file at `abs`, which has `size` bytes; undefined for a binary file. */
async function readRange(abs: string, size: number, start: number, count: number, signal: AbortSignal) {
  if (size > LOADED_MAX_BYTES) {
    const perLine = String(start + count).length + 2; // the number, the bar and the newline
    return linesInFile(abs, { start, count, room: READ_MAX_CHARS - NOTE_CHARS, perLine, signal });
  }
  const text = decodeText(await readPlainFile(abs));
  return text.includes('\u0000') ? undefined : linesIn(text, start, count);
}

/** The answer that shows these lines of a text file of `size` bytes, from line `start` on, and how many they are. */
function textAnswer({ lines, total }: LineRange, start: number, size: number): { output: string; shown: number } {
  const width = String(start + lines.length).length;
  const body = lines.map((l, i) => `${String(start + i).padStart(width)}│${l}`).join('\n');
  const next = start + lines.length;
  const more =
    total === undefined
      ? `\n… more lines follow: read on with offset ${next}, or use grep to find a place in this file (${bytes(size)})`
      : next <= total
        ? `\n… ${total - next + 1} more lines (use offset)`
        : '';
  return { output: truncate(body + more, READ_MAX_CHARS), shown: lines.length };
}

/** How many lines above a `path:line` location read_file starts, so the named line sits near the top of the output. */
const LINES_ABOVE = 10;

/**
 * Turns a `path:line` or `path:line:column` location, as grep, compiler errors and tracebacks print it, into the file
 * and an offset LINES_ABOVE lines before the line. An explicit offset wins, unless it is 0 or less (see givenNumber).
 * A Windows drive path (`C:\x`) has no line suffix, so it is left alone. Pure, so the admission step can run it before
 * the permission checks.
 */
export function splitLineSuffix<A extends { path: string; offset?: number }>(args: A): A {
  if (givenNumber(args.offset) !== undefined) return args;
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
  description:
    'Read a text file, PDF, Word, Excel or PowerPoint file, or picture. Returns numbered lines. Use offset/limit for big files.',
  schema: z.object({
    path: z.string().describe('File path, relative to the working directory'),
    offset: z.number().optional().describe('First line to read (1-based)'),
    limit: z.number().optional().describe('Max lines to read (default 400)'),
  }),
  risk: 'safe',
  traits: traitsFor({
    showsPath: 'read',
    underReadRules: true,
    labelPath: true,
    readsOnly: () => true,
    sharesPictures: true,
  }),
  outputHint: 'call read_file again with offset and limit for the omitted lines (line numbers are in the output).',
  fixArgs: splitLineSuffix,
  brings: () => FILE_TEXT,
  label: (a) => rel(a.path),
  alwaysAsk: (a, ctx) => {
    const path = resolvePath(ctx.cwd, a.path);
    return isOwnMoneyOutput(path, ctx) ? undefined : secretPathReason(path, ctx.cwd);
  },
  async run(args, ctx) {
    const { path, offset = 1, limit = READ_LIMIT } = args;
    const abs = resolvePath(ctx.cwd, path);
    const info = await stat(abs).catch(() => undefined);
    if (!info)
      return { output: `File not found: ${path}.${notFoundHint(path, ctx)}`, isError: true, summary: 'not found' };
    if (info.isDirectory())
      return { output: `${path} is a directory — use list_dir.`, isError: true, summary: 'is a directory' };
    const special = specialKind(info);
    if (special) return { output: specialFileNote(path, special), isError: true, summary: 'not a regular file' };
    const start = Math.max(1, Math.floor(offset));
    // A limit below 1 would read nothing, which no call means: it counts as left out.
    const count = limit >= 1 ? Math.floor(limit) : READ_LIMIT;
    const document = await openForReading(path, abs, info.size, ctx);
    if (document && 'output' in document) return document;
    const range = document
      ? { lines: document.lines.slice(start - 1, start - 1 + count), total: document.lines.length }
      : await readRange(abs, info.size, start, count, ctx.signal);
    if (!range) return { output: 'Binary file; not shown.', isError: true, summary: 'binary' };
    const { total } = range;
    // A range with no lines in it gets a sentence, never an empty result: a small model paging past the end (or
    // re-reading its old range after an edit shortened the file) can't tell an empty answer from a failed read.
    if (total === 0)
      return {
        output: document ? `${path} is ${document.what}, and there is no text in it.` : `${path} is empty.`,
        summary: 'empty',
      };
    if (total !== undefined && start > total) {
      const length = `${total} line${total === 1 ? '' : 's'}`;
      return {
        output: `${path} has ${length}, so there is nothing at line ${namedLine.get(args) ?? start}. Read it from an earlier offset.`,
        summary: 'past the end',
      };
    }
    const { output, shown } = document
      ? documentAnswer(document, { start, asked: range.lines, maxChars: READ_MAX_CHARS }, ctx)
      : textAnswer(range, start, info.size);
    if (ctx.inContext?.('read_file', output)) {
      // Small models lose track of what's above them: refusing a short re-read stalled them in the live bench, so a
      // small range comes back again. Only a large one, which would cost real context, points back to the copy above.
      // It also comes back when write_file no longer goes by the copy above, since a command or an edit may have changed
      // the file: it asks for this read then, and pointing to that copy would leave the model no way on (#446).
      const isShort = shown <= REREAD_MAX_LINES && output.length <= REREAD_MAX_CHARS;
      if (isShort || ctx.showsMore?.(realTarget(abs) ?? abs, output))
        return {
          output: `(unchanged since you last read it)\n${output}`,
          summary: `${countOf(shown, 'line')}, unchanged`,
        };
      return {
        output: `${path} (lines ${start}-${start + shown - 1}) is unchanged since you last read it — that output is already above in this conversation. Use it; don't read this file again unless you edit it.`,
        summary: 'already read',
      };
    }
    return { output, summary: countOf(shown, 'line') };
  },
});

/**
 * A note for an empty pattern result when the pattern names a folder list_dir leaves out (build/*, dist/**): the files
 * may be there, and saying "No matches." alone made the model conclude they were not (#302).
 */
function skippedFolderNote(pattern: string): string {
  const named = pattern.split('/').find((seg) => IGNORED.has(seg));
  if (!named) return '';
  return ` list_dir skips ${named} folders when it searches, so files inside one are not listed. Pass path to list its contents.`;
}

/**
 * Whether `path` is a long output of this very conversation, cut and kept with the money records (moneyScratchDir): it
 * was shown part of it and told to read the rest here, so that isn't asked about.
 */
function isOwnMoneyOutput(path: string, { holdsMoney, conversation }: ToolContext): boolean {
  if (!holdsMoney || !conversation) return false;
  const [folder, real] = [realTarget(join(moneyScratchDir(), conversation)), realTarget(path)];
  return folder !== undefined && real !== undefined && within(folder, real);
}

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
  traits: traitsFor({ showsPath: 'listed', pathIs: 'folder', underReadRules: true, readsOnly: () => true }),
  brings: () => FILE_TEXT,
  label: (a) => [rel(a.path ?? '.'), a.pattern].filter(Boolean).join(' '),
  alwaysAsk: (a, ctx) => {
    const root = resolvePath(ctx.cwd, a.path ?? '.');
    return secretPathReason(root, ctx.cwd) ?? patternAskReason(root, a.pattern ?? '', ctx.cwd);
  },
  async run({ path = '.', pattern, depth = 2 }, ctx) {
    const root = resolvePath(ctx.cwd, path);
    const blocked = blockedFiles(ctx, 'list_dir');
    const info = await stat(root).catch(() => undefined);
    if (!info) {
      const hint = hasWildcard(path) ? ' Give the folder as path and the glob as pattern.' : notFoundHint(path, ctx);
      return { output: `Folder not found: ${path}.${hint}`, isError: true, summary: 'not found' };
    }
    if (!info.isDirectory())
      return { output: `${path} is a file — use read_file.`, isError: true, summary: 'is a file' };
    if (pattern) {
      const { glob } = await import('node:fs/promises');
      const out = new Set<string>();
      const patterns = splitGlobs(pattern);
      // Node's glob follows a symlink that a segment names literally (`{docs,x}/*`, `doc[s]/*`), so a link inside
      // the folder can lead the listing anywhere. Matches that really live outside the folder are left out.
      const realBase = realTarget(root);
      let outside = 0;
      let secret = 0;
      const isUnasked = isUnaskedSecret(root, pattern, ctx.cwd);
      for await (const f of glob(patterns, {
        cwd: root,
        exclude: (n: string | { name: string }) => IGNORED.has(typeof n === 'string' ? n.split('/').pop()! : n.name),
      })) {
        const at = resolve(root, f); // not join: a pattern can name a full path, which would be put under root
        const real = realTarget(at);
        if (!realBase || !real || !within(realBase, real)) {
          outside++;
          continue;
        }
        if (blocked.test(at)) continue;
        if (isUnasked(at, real)) {
          secret++;
          continue;
        }
        out.add(f);
        // One past the cap, so a listing with exactly 300 matches isn't reported as cut short.
        if (out.size > LIST_MATCH_CAP) break;
      }
      const capped = out.size > LIST_MATCH_CAP;
      const shown = [...out].slice(0, LIST_MATCH_CAP);
      const note =
        (outside
          ? `\n(${countOf(outside, 'match', 'matches')} left out: outside ${displayPath(ctx.cwd, root)}, or led there by a symlink. Give the folder they are in as path to list it.)`
          : '') +
        secretNote(secret, 'match', 'matches') +
        (capped ? `\n(stopped at ${LIST_MATCH_CAP}; narrow the pattern)` : '') +
        blocked.note();
      const skipped = shown.length ? '' : (patterns.map(skippedFolderNote).find(Boolean) ?? '');
      return {
        output: (shown.sort().join('\n') || `No matches.${skipped}`) + note,
        summary: countOf(shown.length, 'match', 'matches'),
      };
    }
    const lines: string[] = [];
    let count = 0;
    // A listing never follows a link below its root, so a folder's real path is its parent's and its name.
    const isSecret = secretsIn(root, ctx.cwd);
    let secret = 0;
    async function walk(dir: string, real: string, d: number, indent: string) {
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
        if (!e.isDirectory() || d <= 1) continue;
        const at = join(real, e.name);
        if (isSecret(at)) secret += (await readdir(at).catch(() => [])).length;
        else await walk(join(dir, e.name), at, d - 1, indent + '  ');
      }
    }
    await walk(root, realRoot(root), depth, '');
    if (count >= 400) lines.push('… (truncated)');
    const note = secretNote(secret, 'entry', 'entries') + blocked.note();
    return { output: (lines.join('\n') || '(empty)') + note, summary: countOf(count, 'entry', 'entries') };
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
  traits: traitsFor({
    showsPath: 'searched',
    pathIs: 'folder',
    underReadRules: true,
    listsMatches: true,
    readsOnly: () => true,
  }),
  brings: () => FILE_TEXT,
  label: (a) => `"${a.pattern}"${a.path ? ` in ${rel(a.path)}` : ''}`,
  // A glob like "**" reaches hidden folders, so searching a folder that holds ~/.ssh asks too.
  alwaysAsk: (a, ctx) => searchSecretReason(resolvePath(ctx.cwd, a.path ?? '.'), ctx.cwd),
  async run({ pattern, path = '.', glob }, ctx) {
    const target = resolvePath(ctx.cwd, path);
    const info = await stat(target).catch(() => undefined);
    if (!info) {
      const hint = hasWildcard(path)
        ? ' Give a folder or file as path, and the pattern for file names as glob.'
        : notFoundHint(path, ctx);
      return { output: `Not found: ${path}.${hint}`, isError: true, summary: 'not found' };
    }
    // rg passes over a pipe or device it meets in a folder, but reads one it is given, and never comes back.
    const special = specialKind(info);
    if (special) return { output: specialFileNote(path, special), isError: true, summary: 'not a regular file' };
    if (!(await canRead(target, info.isDirectory())))
      return {
        output: `Couldn't read ${path}: permission denied. Nothing was searched.`,
        isError: true,
        summary: "can't be read",
      };
    const problem = splitGlobs(glob ?? '')
      .map(globProblem)
      .find(Boolean);
    if (glob && problem) return invalidGlob(glob, problem);
    const blocked = blockedFiles(ctx);
    // rg reads a glob from the folder it runs in, so a search outside the project runs in the folder it searches.
    const folder = info.isDirectory() ? target : dirname(target);
    const root = within(ctx.cwd, folder) ? ctx.cwd : folder;
    const { flags: skips, note: nothingNote } = await leftOut(target, root, ctx);
    const globs = rgGlobs(glob ?? '', root, folder);
    const which = [...globs.map((g) => `--glob=${g}`), ...skips];
    const args = ['--json', '-m', String(PER_FILE_CAP + 1), ...which];
    const searchFor = async (regex: string): Promise<GrepResult> => {
      const search = (flags: string[]) =>
        searchWithRg(
          [...args, ...flags, '--regexp', regex, '--', target],
          { query: regex, target, root, nothingNote },
          ctx,
          blocked,
        );
      // A model often guesses the case of an identifier ("userid" for "userId"). When nothing matches, try once more
      // ignoring case, so a wrong guess finds the code instead of reading as "it doesn't exist".
      const withCaseRetry = async (flags: string[]) => {
        const r = await search(flags);
        if (r.summary !== 'no matches' || !hasCasedLetters(regex)) return r;
        const loose = await search([...flags, '--ignore-case']);
        return loose.summary === 'no matches' ? r : { ...loose, output: `${CASE_NOTE}\n${loose.output}` };
      };
      const found = await searchAsMeant(withCaseRetry);
      if (found !== 'no rg') return glob && isGlobError(found) ? invalidGlob(glob) : found;
      return (await grepFallback(regex, { target, root, globs, cwd: ctx.cwd, blocked })) ?? noFileMatches(glob);
    };
    const found = await searchFor(pattern);
    if (found.summary !== 'no matches') return found;
    if (glob && !(await hasFile([...which, '--', target], root, ctx))) return noFileMatches(glob, `\n${nothingNote}`);
    // The pattern may be written for another tool: `/needle/i`, `"needle"`, `a\|b`.
    const meant = patternMeant(pattern);
    const other = meant === undefined ? found : await searchFor(meant);
    if (other.isError || other.summary === 'no matches') return found;
    const note = `Nothing matches ${pattern} as it is written. Write ${meant} instead. Its matches:`;
    return { ...other, output: `${note}\n${other.output}` };
  },
});

/** Whether a path the model gave is really a glob. "[" is left out: it is in ordinary folder names ("[id]"). */
const hasWildcard = (path: string) => /[*?{]/.test(path);

/** Whether quail may read the file, or list and open the folder, at `abs`. */
const canRead = (abs: string, isFolder: boolean): Promise<boolean> =>
  access(abs, isFolder ? constants.R_OK | constants.X_OK : constants.R_OK).then(
    () => true,
    () => false,
  );

/** The answer when the glob, not the pattern, is why nothing was found. */
const noFileMatches = (glob = '', note = ''): GrepResult => ({
  output: `No file matches the glob "${glob}", so nothing was searched. Write it like "*.ts" or "src/**/*.ts"; to search one folder, give it as path.${note}`,
  summary: 'no file matches the glob',
});

/** The answer to a glob that can't be read, in place of ripgrep's error, which doesn't say what to write. */
const invalidGlob = (glob: string, advice?: string): GrepResult => ({
  output: `The glob "${glob}" isn't valid, so nothing was searched. ${advice ? `${advice}, or give` : 'Give'} a simple one like "*.ts".`,
  isError: true,
  summary: 'invalid glob',
});

/** Whether a search failed on a glob that globProblem let through. */
const isGlobError = (r: GrepResult) => !!r.isError && /error parsing glob/.test(r.output);

type GrepResult = Pick<ToolResult, 'output' | 'summary' | 'isError' | 'card'>;

/**
 * Runs `search` (which takes rg's extra flags) with the pattern read as a regex, then in the ways it may have been
 * meant when rg can't compile it. 'no rg' when rg isn't installed.
 */
async function searchAsMeant(search: (flags: string[]) => Promise<GrepResult>): Promise<GrepResult | 'no rg'> {
  let failed: RgError;
  try {
    return await search([]);
  } catch (e) {
    failed = e as RgError;
  }
  if (failed.code === 'ENOENT') return 'no rg';
  if (!isRegexParseError(failed)) return rgFailure(failed);
  // rg names its other engine for a pattern only that one runs: "needle(?!Bar)", which as plain text finds nothing.
  if (/--pcre2 flag/.test(failed.stderr ?? '')) {
    try {
      return await search(['--pcre2']);
    } catch (e) {
      // A build of rg without that engine, or a pattern that isn't valid for it either, goes on as plain text.
      if (!/regex parse error|PCRE2/.test((e as RgError).stderr ?? '')) return rgFailure(e);
    }
  }
  // "foo(" isn't a regex, but the model most likely meant the text. Search it as plain text and say so.
  return search(['--fixed-strings']).then((r) => ({ ...r, output: `${PLAIN_TEXT_NOTE}\n${r.output}` }), rgFailure);
}

/** Whether rg has any file to search with `args`. True when rg can't say, so the glob isn't blamed for that. */
const hasFile = (args: string[], root: string, ctx: SearchContext): Promise<boolean> =>
  runRg(['--files', '--quiet', ...args], root, ctx).then(
    () => true,
    (e: RgError) => e.code !== 1,
  );

/**
 * Whether `abs` is in a git repository, told as rg tells it: by a .git in the folder or one above it (a file, not a
 * folder, in a worktree).
 */
function inGitRepo(abs: string): boolean {
  let dir = realTarget(abs) ?? abs;
  while (!existsSync(join(dir, '.git'))) {
    if (dir === dirname(dir)) return false;
    dir = dirname(dir);
  }
  return true;
}

/** rg's flags for leaving out the folders list_dir skips. They go after the model's glob: the last one that matches wins. */
const SKIP_FOLDERS = [...IGNORED].map((name) => `--glob=!${name}`);

/**
 * What rg leaves out of a search in `target`, as its flags, and the note that says so when nothing was found.
 *
 * In a git repository .gitignore alone decides: a build folder that is tracked is source. Outside one rg ignores
 * .gitignore unless told not to, and filled the results with matches in node_modules (#322); there the folders
 * list_dir skips are skipped too, since many such projects have no .gitignore.
 *
 * A folder in which that leaves nothing to search is one .gitignore covers (`dist/**`). It was asked for by name, so
 * it is searched without .gitignore (#445).
 */
async function leftOut(target: string, root: string, ctx: SearchContext): Promise<{ flags: string[]; note: string }> {
  const inRepo = inGitRepo(target);
  const usual = inRepo ? [] : ['--no-require-git', ...SKIP_FOLDERS];
  if (await hasFile([...usual, '--', target], root, ctx))
    return { flags: usual, note: inRepo ? HIDDEN_NOTE : SKIPPED_NOTE };
  return { flags: ['--no-ignore-vcs', ...SKIP_FOLDERS], note: SKIPPED_NOTE };
}

/** Put on the first line of a search that was run as plain text because the pattern isn't a valid regex. */
const PLAIN_TEXT_NOTE = "Searched as plain text: the pattern isn't a valid regex.";

/** Put on the first line of a search that found matches only once the case of the pattern was ignored. */
const CASE_NOTE = 'No matches with that exact case. Matches ignoring case:';

/** A pattern with no letters that change case (like "(\\d+)") gives the same result ignoring case, so it isn't retried. */
const hasCasedLetters = (pattern: string) => pattern.toLowerCase() !== pattern.toUpperCase();

type RgError = { code?: number | string; stderr?: string };

/** Whose search it is: `cwd` is the project, which need not be the folder that is searched. */
type SearchContext = { cwd: string; signal: AbortSignal };

/** rg exits 2 with "regex parse error" for a pattern it can't compile. Any other failure is returned as it is. */
const isRegexParseError = (err: RgError) => err.code === 2 && /regex parse error/.test(err.stderr ?? '');

const rgFailure = (e: unknown) => ({ output: (e as RgError).stderr || String(e), isError: true });

/**
 * Runs rg in `root` with `args` and formats its matches as file:line:text, leaving out files the deny or ask rules
 * cover. The first search and its retries all come through here, so their filtering can't differ. Rejects when rg
 * fails (exit 1 means no matches, not a failure). `nothingNote` follows "No matches.": it says what wasn't searched.
 */
async function searchWithRg(
  args: string[],
  { query, target, root, nothingNote }: { query: string; target: string; root: string; nothingNote: string },
  ctx: SearchContext,
  blocked: ReturnType<typeof blockedFiles>,
) {
  // --regexp and "--": a pattern like "--watch" is searched for, never read as one of rg's flags (--pre runs programs).
  // --json gives each match's file name as its own field, so no name (a colon or newline in it) can pose as another.
  // (--max-columns doesn't apply to --json, so runRg shrinks long lines while reading and rgMatches cuts to 300.)
  const { stdout, missed, stopped, dropped } = await runRg(args, root, ctx).then(
    (r) => ({ ...r, missed: NOTHING_MISSED }),
    (e: RgError & { stdout?: string }) => {
      if (e.code === 1) return { stdout: '', missed: NOTHING_MISSED, stopped: false, dropped: 0 };
      const files = missedFiles(e.stderr ?? '');
      if (e.code === 2 && files) return { stdout: e.stdout ?? '', missed: files, stopped: false, dropped: 0 };
      throw e;
    },
  );
  const lines: string[] = [];
  // The card is made from the same matches as the lines, after the same filters.
  const found: FoundMatch[] = [];
  // rg was asked for one match more than the cap per file, so a file at the cap plus one had more than it shows.
  const perFile = new Map<string, number>();
  const overCap: string[] = [];
  for (const m of rgMatches(stdout)) {
    if (blocked.test(resolve(root, m.file))) continue;
    // One file searched on its own: show only line numbers, as rg does.
    const shown = m.file.startsWith(`${ctx.cwd}/`) ? m.file.slice(ctx.cwd.length + 1) : m.file;
    const seen = (perFile.get(m.file) ?? 0) + 1;
    perFile.set(m.file, seen);
    if (seen > PER_FILE_CAP) {
      overCap.push(m.file === target ? 'the file' : shown.replace(/\n/g, '\\n'));
      continue;
    }
    const prefix = m.file === target ? '' : `${shown.replace(/\n/g, '\\n')}:`;
    lines.push(`${prefix}${m.line}:${m.text}`);
    // Positions are converted only for the hits the card can take: the walk along a long line is not free.
    if (found.length < CARD_MAX_HITS)
      found.push({
        path: shown,
        hit: { line: Number(m.line), text: m.raw, spans: m.byteSpans && utf16Spans(m.raw, m.byteSpans) },
      });
  }
  // A file the deny or ask rules cover is left out of the note too, so its name doesn't leak.
  const names = (paths: string[]) =>
    paths
      .map((p) => resolve(root, p)) // rg prints paths as it reached them; the rules need absolute ones
      .filter((p) => !blocked.test(p))
      .map((p) => shownPath(ctx.cwd, p));
  const skipped =
    missedNote("couldn't read", names(missed.unreadable)) +
    missedNote("couldn't finish", names(missed.unfinished), TOO_MANY_WAYS);
  if (!lines.length) return { output: `No matches.\n${nothingNote}${skipped}${blocked.note()}`, summary: 'no matches' };
  const cut = cutNote(lines.length, overCap, stopped, dropped);
  return {
    output: truncate(lines.slice(0, TOTAL_CAP).join('\n'), 15000) + cut + skipped + blocked.note(),
    summary: countOf(lines.length, 'match', 'matches', overCap.length > 0 || !!stopped || !!dropped),
    card: matchesCard(query, found, {
      total: lines.length,
      partial: overCap.length > 0 || stopped || dropped > 0 || skipped !== '',
    }),
  };
}

/** One match as a card takes it: the file as the text names it, and the line as it was read. */
export interface FoundMatch {
  path: string;
  hit: MatchHit;
}

/** The hits under their files, each file where its first hit came. */
function groupedByFile(found: FoundMatch[]): MatchFile[] {
  const files = new Map<string, MatchHit[]>();
  for (const { path, hit } of found) {
    const hits = files.get(path);
    if (hits) hits.push(hit);
    else files.set(path, [hit]);
  }
  return [...files].map(([path, hits]) => ({ path, hits }));
}

/**
 * The card for a search's matches. `found` holds only what may be shown: a file the rules cover must be gone before
 * this, so that it is in no count either. `total` is for matches there are beyond `found`, and `partial` says the
 * search stopped counting.
 */
export function matchesCard(query: string, found: FoundMatch[], counts: { total?: number; partial?: boolean } = {}) {
  return buildMatchesCard({
    query,
    files: groupedByFile(found.slice(0, CARD_MAX_HITS)),
    total: counts.total ?? found.length,
    partial: counts.partial,
  });
}

/** The most matches grep shows from one file, and in all. A result over either says so (#250). */
const PER_FILE_CAP = 50;
const TOTAL_CAP = 200;

/** What was left out of a search, in a sentence the model can act on; empty when nothing was. */
function cutNote(found: number, overCap: string[], stopped: boolean, dropped = 0): string {
  const parts: string[] = [];
  if (found > TOTAL_CAP) parts.push(`Showing the first ${TOTAL_CAP} of ${found} matches.`);
  const files = [...new Set(overCap)];
  if (files.length)
    parts.push(
      `${files.length === 1 ? files[0] : `${files.length} files`} had more than ${PER_FILE_CAP} matches; only the first ${PER_FILE_CAP} of each are shown.`,
    );
  if (dropped) parts.push(`${dropped} very long matching line${dropped === 1 ? ' was' : 's were'} left out.`);
  if (stopped) parts.push('The search stopped early because its output was too big.');
  if (!parts.length) return '';
  return `\n(${parts.join(' ')} Narrow it with a more specific pattern, path or glob to see the rest.)`;
}

/**
 * The most rg output grep keeps, before the search stops. A line longer than RG_LINE_CAP is kept only as the part grep
 * shows of it, and one longer than RG_READ_CAP is not even read to its end: its head stands in for it.
 */
const RG_OUTPUT_CAP = 8_000_000;
const RG_LINE_CAP = 8_000;
const RG_READ_CAP = 8_000_000;
const HEAD_KEEP = 2_000;
const NUMBER_SCAN = 40;

/**
 * A match line of `rg --json` cut down to its head, rebuilt as a short valid line. The path comes first and the matched
 * text after it; the line number follows the text, so runRg finds it while streaming (`lineNumber`) instead of from a
 * tail, which the submatches of a line with many hits would push out. A line whose number was not found is shown as
 * line "?". Undefined only when the path can't be read from the head. `matchAt` is the byte the first match starts at:
 * when the head doesn't reach it, the text says so (#508).
 */
export function shrinkRgLine(
  head: string,
  lineNumber: string | undefined,
  matchAt: number | undefined = 0,
): string | undefined {
  const start =
    /^\{"type":"match","data":\{"path":(\{"(?:text|bytes)":"(?:[^"\\]|\\.)*"\}),"lines":\{"(text|bytes)":"((?:[^"\\]|\\.)*)/.exec(
      head,
    );
  if (!start) return undefined;
  let text = '';
  // The text is cut mid-string, so a half escape at the cut (a lone backslash, a split \uXXXX) is dropped.
  if (start[2] === 'text') {
    for (let cut = start[3].length; cut >= Math.max(0, start[3].length - 12); cut--) {
      try {
        text = JSON.parse(`"${start[3].slice(0, cut)}"`) as string;
        break;
      } catch {}
    }
  }
  if (matchAt >= SHOWN_CHARS - SHOWN_BEFORE) {
    const note = `… [the match is further along this line, at byte ${matchAt.toLocaleString('en-US')}]`;
    text = headText(text, SHOWN_CHARS - note.length) + note;
  }
  const n = lineNumber ?? '"?"';
  return `{"type":"match","data":{"path":${start[1]},"lines":{"text":${JSON.stringify(text)}},"line_number":${n}}}`;
}

/**
 * Runs rg in `root` and collects its output a line at a time, shrinking any line longer than RG_LINE_CAP and stopping
 * rg when the kept output passes RG_OUTPUT_CAP. exec's maxBuffer failed the whole search when one minified file matched
 * (#251).
 * Rejects like execFile did: with `code` (the exit status, or ENOENT), `stderr` and `stdout`, except exit 1 (no matches).
 */
function runRg(
  args: string[],
  root: string,
  { cwd, signal }: SearchContext,
): Promise<{ stdout: string; stopped: boolean; dropped: number }> {
  return new Promise((resolveRun, reject) => {
    const child = spawn(trustedProgram('rg', cwd), args, { cwd: root, signal, stdio: ['ignore', 'pipe', 'pipe'] });
    const kept: string[] = [];
    let keptSize = 0;
    let stopped = false;
    let line = '';
    let head: string | undefined;
    let scan = '';
    let lineNumber: string | undefined;
    let matchAt: number | undefined;
    let dropped = 0;
    let stderr = '';
    const finishLine = () => {
      const long = head !== undefined || line.length > RG_LINE_CAP;
      const whole = head !== undefined ? shrinkRgLine(head, lineNumber, matchAt) : long ? shownRgLine(line) : line;
      if (long && !whole) dropped++;
      line = '';
      head = undefined;
      scan = '';
      lineNumber = undefined;
      matchAt = undefined;
      if (!whole) return;
      kept.push(whole);
      keptSize += whole.length + 1;
      if (keptSize > RG_OUTPUT_CAP && !stopped) {
        stopped = true;
        child.kill();
      }
    };
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      if (stopped) return;
      const parts = chunk.split('\n');
      for (const [i, part] of parts.entries()) {
        if (i > 0) finishLine();
        let added = false;
        if (head === undefined) {
          line += part;
          if (line.length > RG_READ_CAP) {
            head = line.slice(0, HEAD_KEEP);
            scan = line.slice(HEAD_KEEP - NUMBER_SCAN);
            line = '';
            added = true;
          }
        }
        if (head !== undefined) {
          // The line number follows the matched text: the first `"},"line_number":N` after it.
          if (!added) scan += part;
          if (lineNumber === undefined) lineNumber = /"\},"line_number":(\d+),/.exec(scan)?.[1];
          // Then the matches. A quote inside the text of the line or of a match has a backslash, so neither fits here.
          if (matchAt === undefined && lineNumber !== undefined) {
            const start = /"start":(\d+),/.exec(scan)?.[1];
            matchAt = start === undefined ? undefined : Number(start);
          }
          scan = scan.slice(-NUMBER_SCAN);
        }
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      if (stderr.length < 100_000) stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (line || head !== undefined) finishLine();
      const stdout = kept.join('\n');
      if (stopped || code === 0) resolveRun({ stdout, stopped, dropped });
      else reject(Object.assign(new Error(`rg exited with ${code}`), { code, stderr, stdout }));
    });
  });
}

/**
 * Put on a search that found nothing: rg skips hidden folders and .gitignore'd files unless they are the path given, so
 * "No matches." alone reads as proof the text isn't in the project.
 */
const HIDDEN_NOTE = "Hidden folders and .gitignore'd files were skipped; give their path to search them.";

/** HIDDEN_NOTE for a search that skips the folders list_dir does (leftOut). */
const SKIPPED_NOTE =
  "Hidden folders, .gitignore'd files, and folders like node_modules, dist and build were skipped; give their path to search them.";

/** The files rg passed over: those it could not open, and those where a look-around pattern hit PCRE2's match limit. */
type Missed = { unreadable: string[]; unfinished: string[] };
const NOTHING_MISSED: Missed = { unreadable: [], unfinished: [] };

/**
 * The files rg passed over, from its stderr, or undefined when stderr holds any other error. rg exits 2 both for a
 * file it can't search and for a bad pattern or path. Only the first is a partial result, so any other error line makes
 * the failure stand.
 */
function missedFiles(stderr: string): Missed | undefined {
  // Every line ends in \n, so what follows the last one is a line that was cut off (runRg keeps only so much).
  const lines = stderr.split('\n').slice(0, -1).filter(Boolean);
  const missed: Missed = { unreadable: [], unfinished: [] };
  for (const line of lines) {
    const unreadable = /^rg: (.+): Permission denied \(os error 13\)$/.exec(line);
    const unfinished = /^rg: (.+): PCRE2: error matching: .+$/.exec(line);
    if (unreadable) missed.unreadable.push(unreadable[1]);
    else if (unfinished) missed.unfinished.push(unfinished[1]);
    else return undefined;
  }
  return lines.length ? missed : undefined;
}

/** Why a file is unfinished, and what to do: the limit is there so that such a search ends. */
const TOO_MANY_WAYS = '. The pattern can match there in too many ways; write a simpler one to search it.';

/** A path relative to the project when it is inside it, as the match lines show it. */
const shownPath = (cwd: string, abs: string) => (abs.startsWith(`${cwd}/`) ? abs.slice(cwd.length + 1) : abs);

/** Names up to five files that were passed over, so a folder full of them doesn't flood the reply. Empty for none. */
function missedNote(what: string, names: string[], advice = ''): string {
  if (!names.length) return '';
  const shown = names.slice(0, 5).join(', ');
  const more = names.length > 5 ? `, and ${names.length - 5} more` : '';
  return `\n(${what}: ${shown}${more}${advice})`;
}

/** rg's text or bytes field (`{"text": …}` or `{"bytes": base64}` for names and lines that aren't UTF-8). */
const rgText = (v: { text?: string; bytes?: string } | undefined) =>
  v?.text ?? (v?.bytes ? Buffer.from(v.bytes, 'base64').toString() : '');

/** The most characters of a matching line that grep shows. */
const SHOWN_CHARS = 300;

/** How much of that comes before a match too far along the line for the line's start to show it. */
const SHOWN_BEFORE = 100;

/**
 * The part of a matching line that grep shows: its start, or, when the match is further along, the text around it
 * between `…` (#489). A long match counts as shown once its first characters are.
 */
function aroundMatch(line: string, at: number, length: number): string {
  if (at + Math.min(length, SHOWN_BEFORE) <= SHOWN_CHARS) return headText(line, SHOWN_CHARS);
  const room = SHOWN_CHARS - 2; // for the marks
  const from = Math.min(at - SHOWN_BEFORE, line.length - room);
  const part = headText(line.slice(splitsPair(line, from) ? from + 1 : from), room);
  return `…${part}${from + room < line.length ? '…' : ''}`;
}

/**
 * rg's match positions, which count bytes of the UTF-8 line, as offsets into the string. A span that does not start
 * and end between two characters of `text` (the text was shortened, say) or covers nothing is dropped.
 */
export function utf16Spans(text: string, byteSpans: [number, number][]): [number, number][] {
  const wanted = new Set(byteSpans.flat());
  const last = Math.max(0, ...wanted);
  const units = new Map<number, number>();
  let byte = 0;
  let unit = 0;
  for (const char of text) {
    if (byte >= last) break;
    if (wanted.has(byte)) units.set(byte, unit);
    byte += Buffer.byteLength(char);
    unit += char.length;
  }
  if (wanted.has(byte)) units.set(byte, unit);
  return byteSpans.flatMap(([from, to]): [number, number][] => {
    const start = units.get(from);
    const end = units.get(to);
    return start !== undefined && end !== undefined && end > start ? [[start, end]] : [];
  });
}

/** A match of `rg --json`: `text` is the part of the line the model sees, `raw` the whole of it for the card. */
interface RgMatch {
  file: string;
  line: number | string;
  text: string;
  raw: string;
  byteSpans?: [number, number][];
}

/**
 * One line of `rg --json` output as a match: file, line number and the part of the line to show (aroundMatch). A line
 * that isn't UTF-8 comes as bytes, whose positions don't fit the decoded string, so it has no spans; nor does one that
 * shownRgLine shortened.
 */
function rgMatch(json: string): RgMatch | undefined {
  if (!json.startsWith('{"type":"match"')) return;
  try {
    const { data } = JSON.parse(json) as {
      data: {
        path?: { text?: string; bytes?: string };
        lines?: { text?: string; bytes?: string };
        line_number?: number | string;
        submatches?: { start: number; end: number }[];
      };
    };
    const text = rgText(data.lines);
    const raw = text.replace(/\r?\n$/, '');
    // rg counts in bytes.
    const { start, end } = data.submatches?.[0] ?? { start: 0, end: 0 };
    const bytes = data.lines?.bytes ? Buffer.from(data.lines.bytes, 'base64') : Buffer.from(text);
    const at = bytes.subarray(0, start).toString().length;
    const byteSpans = data.lines?.text === undefined ? undefined : data.submatches;
    return {
      file: rgText(data.path),
      line: data.line_number ?? 0,
      text: aroundMatch(raw, at, end - start),
      raw,
      // No line holds more highlights than the card has characters for.
      byteSpans: byteSpans?.slice(0, CARD_MAX_DESCRIPTION).map((m) => [m.start, m.end]),
    };
  } catch {
    return;
  }
}

/** The matches in `rg --json` output. */
const rgMatches = (stdout: string): RgMatch[] => stdout.split('\n').flatMap((raw) => rgMatch(raw) ?? []);

/** A match line of `rg --json` rebuilt with only the part of the text that is shown. */
function shownRgLine(raw: string): string | undefined {
  const m = rgMatch(raw);
  const data = m && { path: { text: m.file }, lines: { text: m.text }, line_number: m.line };
  return data && JSON.stringify({ type: 'match', data });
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
    /**
     * Whether a file is covered, without counting it in the note: for a file that is skipped either way. A rule that
     * cannot be checked counts as covering it.
     */
    covers(abs: string): boolean {
      try {
        return seen.get(abs) ?? ctx.readBlocked?.(tool, abs) ?? false;
      } catch {
        return true;
      }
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
    // rg takes "(?i)" at the start for ignoring case; JavaScript has a flag for that.
    const [, inline, rest] = /^(\(\?i\))?(.*)$/s.exec(pattern)!;
    return { re: new RegExp(rest, inline ? 'i' : ''), literal: false };
  } catch {
    return { re: new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), literal: true };
  }
}

/** What the search without ripgrep needs: `globs` are read from `root`, and files are named from `cwd`. */
type WalkedSearch = {
  target: string;
  root: string;
  globs: string[];
  cwd: string;
  blocked: ReturnType<typeof blockedFiles>;
};

/** The search where ripgrep isn't installed. Undefined when no file in the folder matches the globs. */
async function grepFallback(pattern: string, search: WalkedSearch): Promise<GrepResult | undefined> {
  const { target, root, globs, cwd, blocked } = search;
  const { re, literal } = literalPattern(pattern);
  let searched = 0;
  // Like rg, follow a symlink given as the target but not ones found inside it (a link could lead to ~/.ssh).
  // Set when a file was not searched: the card stands in for the text, so it must not give its count as complete.
  let skipped = false;
  async function findHits(regex: RegExp) {
    const hits: string[] = [];
    const found: FoundMatch[] = [];
    async function walk(p: string, top = false) {
      if (hits.length > TOTAL_CAP) return;
      const s = await (top ? stat(p) : lstat(p)).catch(() => undefined);
      if (!s || s.isSymbolicLink()) return;
      if (s.isDirectory()) {
        for (const e of await readdir(p)) if (!IGNORED.has(e)) await walk(join(p, e));
      } else if (s.isFile() && (top || matchesGlobs(globs, relative(root, p)))) {
        searched++;
        if (s.size >= 2_000_000) {
          skipped ||= !blocked.covers(p);
          return;
        }
        if (blocked.test(p)) return;
        const text = await readPlainFile(p).then(decodeText, () => {
          skipped = true;
          return '';
        });
        for (const [i, l] of text.split('\n').entries()) {
          const m = hits.length <= TOTAL_CAP ? regex.exec(l) : null;
          if (!m) continue;
          hits.push(`${relative(cwd, p)}:${i + 1}:${aroundMatch(l, m.index, m[0].length)}`);
          found.push({ path: relative(cwd, p), hit: { line: i + 1, text: l } });
        }
      }
    }
    await walk(target, true);
    return { hits, found };
  }
  const exact = await findHits(re);
  if (globs.length && !searched) return undefined;
  // Same retry as the rg path: only when nothing matched, and only if the pattern has letters whose case can change.
  const loose = exact.hits.length || !hasCasedLetters(pattern) ? undefined : await findHits(new RegExp(re.source, 'i'));
  const { hits, found } = loose?.hits.length ? loose : exact;
  const notes = (literal ? `${PLAIN_TEXT_NOTE}\n` : '') + (loose?.hits.length ? `${CASE_NOTE}\n` : '');
  const cut = hits.length > TOTAL_CAP;
  const shown = cut ? hits.slice(0, TOTAL_CAP) : hits;
  const note = cut
    ? `\n(Showing the first ${TOTAL_CAP} matches; there are more. Narrow it with a more specific pattern, path or glob.)`
    : '';
  return {
    output: notes + (shown.join('\n') || 'No matches.') + note + blocked.note(),
    summary: shown.length ? countOf(shown.length, 'match', 'matches', !!cut) : 'no matches',
    card: matchesCard(pattern, found.slice(0, shown.length), { partial: cut || skipped }),
  };
}
