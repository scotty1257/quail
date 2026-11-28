import { execFile } from 'node:child_process';
import { existsSync, lstatSync, readlinkSync, realpathSync } from 'node:fs';
import { lstat, readdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import { credentialsPath } from '../credentials';
import { defineTool, truncate } from './registry';

const run = promisify(execFile);

/** A tool's path argument as a normalised absolute path: relative to cwd, `~` meaning HOME as it is right now. */
export function resolvePath(cwd: string, p: string): string {
  if (p === '~' || p.startsWith('~/')) p = join(homedir(), p.slice(1));
  return resolve(cwd, p);
}

/** `abs` with the home folder shown as ~. */
const tildePath = (abs: string) => {
  const home = homedir();
  return abs === home || abs.startsWith(home + sep) ? `~${abs.slice(home.length)}` : abs;
};

export function displayPath(cwd: string, abs: string): string {
  const rel = relative(cwd, abs);
  if (!rel) return '.';
  if (!rel.startsWith('..')) return rel;
  return tildePath(abs);
}

/** Label-friendly path relative to where quail was started. */
export const rel = (p: string) => displayPath(process.cwd(), resolvePath(process.cwd(), p));

/** True when `p` is `root` or below it, by name only. */
const within = (root: string, p: string) => {
  const r = relative(root, p);
  return r !== '..' && !r.startsWith(`..${sep}`) && !isAbsolute(r);
};

/**
 * Where `abs` really is once symlinks are followed: the realpath of its deepest existing ancestor plus the part that
 * doesn't exist yet. A dangling symlink is followed to the file a write would create. Undefined when that can't be
 * worked out (a symlink loop, a folder quail can't read), which callers treat as unsafe. The native realpath also
 * gives the on-disk case on macOS, so `.GIT/hooks` comes back as `.git/hooks` when that folder exists.
 */
export function realTarget(abs: string, hops = 0): string | undefined {
  if (hops > 40) return; // the kernel's own symlink limit is about this
  const rest: string[] = [];
  let p = abs;
  for (;;) {
    try {
      return join(realpathSync.native(p), ...rest);
    } catch {}
    let info: ReturnType<typeof lstatSync> | undefined;
    try {
      info = lstatSync(p);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') return;
    }
    if (info) {
      if (!info.isSymbolicLink()) return;
      try {
        const link = resolve(realpathSync.native(dirname(p)), readlinkSync(p));
        return realTarget(join(link, ...rest), hops + 1);
      } catch {
        return;
      }
    }
    const parent = dirname(p);
    if (parent === p) return;
    rest.unshift(basename(p));
    p = parent;
  }
}

/** The project root's real path (temp dirs on macOS are under /var, a symlink to /private/var). */
const realRoot = (cwd: string) => realTarget(resolve(cwd)) ?? resolve(cwd);

/**
 * True when `abs` is inside the project after following symlinks, so a committed link like `docs -> ~/.ssh` counts as
 * outside. Fails closed: a path that can't be resolved is not inside.
 */
export function isInside(cwd: string, abs: string): boolean {
  const real = realTarget(abs);
  return real !== undefined && within(realRoot(cwd), real);
}

/** Places in the home folder that hold credentials, and what they hold. */
const HOME_SECRETS: [path: string, holds: string][] = [
  ['.ssh', 'your SSH keys'],
  ['.aws', 'your AWS credentials'],
  ['.gnupg', 'your GPG keys'],
  ['.kube', 'your Kubernetes credentials'],
  ['.docker/config.json', 'your Docker registry logins'],
  ['.netrc', 'your saved logins for remote hosts'],
  ['.npmrc', 'your npm tokens'],
  ['.pypirc', 'your PyPI tokens'],
];

const ENV_FILE = /^\.env(\..+)?$/i;

/** The secret locations, worked out when called so they follow HOME and QUAIL_CONFIG_DIR as they are now. */
function secretLocations(): { real: string; path: string; shown: string; holds: string }[] {
  const home = homedir();
  const creds = credentialsPath();
  return [
    ...HOME_SECRETS.map(([p, holds]) => ({ path: join(home, p), shown: `~/${p}`, holds })),
    { path: creds, shown: tildePath(creds), holds: "quail's saved API keys" },
  ].map((l) => ({ ...l, real: (realTarget(l.path) ?? l.path).toLowerCase() }));
}

/**
 * Why reading `abs` needs a human in every mode, or undefined for an ordinary path: it is (or is inside) a well-known
 * secret location (~/.ssh, ~/.aws, quail's credentials.json, …), or a `.env` file outside the project. Compared by
 * real path and ignoring case, so a symlink or `~/.SSH` doesn't get around it. Reads HOME when called.
 */
export function secretPathReason(abs: string, cwd = process.cwd()): string | undefined {
  const shown = displayPath(cwd, abs);
  const real = realTarget(abs);
  if (real === undefined) return `quail can't tell where ${shown} leads (a symlink loop or a folder it can't read)`;
  const key = real.toLowerCase();
  for (const loc of secretLocations()) {
    if (!within(loc.real, key)) continue;
    return shown === loc.shown
      ? `${shown} holds ${loc.holds}`
      : `${shown} is in ${loc.shown}, which holds ${loc.holds}`;
  }
  if ((ENV_FILE.test(basename(real)) || ENV_FILE.test(basename(abs))) && !within(realRoot(cwd), real))
    return `${shown} is an environment file outside the project, and those usually hold secrets`;
}

/** Like secretPathReason, and also when a secret location is inside the folder being searched. */
function searchSecretReason(root: string, cwd: string): string | undefined {
  const direct = secretPathReason(root, cwd);
  if (direct) return direct;
  const key = realTarget(root)?.toLowerCase();
  const found = key && secretLocations().find((l) => within(key, l.real) && existsSync(l.path));
  if (found) return `${displayPath(cwd, root)} contains ${found.shown}, which holds ${found.holds}`;
}

/**
 * Why a write to `rel` (relative to the project's real path) needs a human: the file runs later, outside the sandbox.
 * Matched at any depth, since a nested clone (`vendor/lib/.git/hooks`), a workspace package's `.husky/` or a
 * sub-folder's `.envrc` runs just the same as the root's.
 */
function runsLaterReason(rel: string): string | undefined {
  const shown = rel.split(sep).join('/');
  // Lower case: on a case-insensitive disk (macOS) `.GIT/hooks` is `.git/hooks`.
  const parts = shown.toLowerCase().split('/');
  const git = parts.indexOf('.git');
  if (git >= 0) {
    const [second, third] = parts.slice(git + 1);
    if (second === 'hooks')
      return `writes a git hook (${shown}), a program git runs outside the sandbox on your next commit, merge or checkout`;
    if (second === 'config' && third === undefined)
      return `changes git's config (${shown}), which can make git run programs (hooksPath, aliases, filters)`;
    return `changes git's own files (${shown}), which can make git run programs or break the repository`;
  }
  if (parts.includes('.quail'))
    return `changes quail's project settings (${shown}); permissions, hooks, commands and agents there apply to later sessions`;
  if (parts.includes('.husky')) return `changes a husky hook (${shown}), a program that runs on your next commit`;
  if (parts.at(-1) === '.envrc') return `changes ${shown}, a shell script direnv runs when you enter that folder`;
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
  label: (a) => rel(a.path),
  alwaysAsk: (a, ctx) => secretPathReason(resolvePath(ctx.cwd, a.path), ctx.cwd),
  async run({ path, offset = 1, limit = 400 }, ctx) {
    const abs = resolvePath(ctx.cwd, path);
    const info = await stat(abs).catch(() => undefined);
    if (!info) return { output: `File not found: ${path}`, isError: true, summary: 'not found' };
    if (info.isDirectory())
      return { output: `${path} is a directory — use list_dir.`, isError: true, summary: 'is a directory' };
    if (info.size > 5_000_000) return { output: `File too large (${info.size} bytes).`, isError: true };
    const text = await readFile(abs, 'utf8');
    if (text.includes('\u0000')) return { output: 'Binary file; not shown.', isError: true, summary: 'binary' };
    const lines = text.split('\n');
    const start = Math.max(1, Math.floor(offset));
    const slice = lines.slice(start - 1, start - 1 + limit);
    const width = String(start + slice.length).length;
    const body = slice.map((l, i) => `${String(start + i).padStart(width)}│${l}`).join('\n');
    const more =
      start - 1 + slice.length < lines.length
        ? `\n… ${lines.length - (start - 1 + slice.length)} more lines (use offset)`
        : '';
    const output = truncate(body + more, 30000);
    // Small models re-read the same files over and over; don't pay for the same content twice.
    if (ctx.inContext?.('read_file', output))
      return {
        output: `${path} (lines ${start}-${start + slice.length - 1}) is unchanged since you last read it — that output is already above in this conversation. Use it; don't read this file again unless you edit it.`,
        summary: 'already read',
      };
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
        out.push(f);
        if (out.length >= 300) break;
      }
      const note = outside
        ? `\n(${outside} matches left out: they lead outside ${displayPath(ctx.cwd, root)} through a symlink. List the link's target with path to see them.)`
        : '';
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
        count++;
        lines.push(`${indent}${e.name}${e.isDirectory() ? '/' : ''}`);
        if (e.isDirectory() && d > 1) await walk(join(dir, e.name), d - 1, indent + '  ');
      }
    }
    await walk(root, depth, '');
    if (count >= 400) lines.push('… (truncated)');
    return { output: lines.join('\n') || '(empty)', summary: `${count} entries` };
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
    // --regexp and "--": a pattern like "--watch" is searched for, never read as one of rg's flags (--pre runs programs).
    const args = ['--line-number', '--no-heading', '--color=never', '--max-columns=300', '-m', '50'];
    if (glob) args.push(`--glob=${glob}`);
    args.push('--regexp', pattern, '--', target);
    try {
      const { stdout } = await run('rg', args, { cwd: ctx.cwd, maxBuffer: 10_000_000, signal: ctx.signal });
      const lines = stdout
        .trim()
        .split('\n')
        .map((l) => (l.startsWith(ctx.cwd) ? l.slice(ctx.cwd.length + 1) : l));
      return { output: truncate(lines.slice(0, 200).join('\n'), 15000), summary: `${lines.length} matches` };
    } catch (e) {
      const err = e as { code?: number | string; stderr?: string };
      if (err.code === 1) return { output: 'No matches.', summary: 'no matches' };
      if (err.code === 'ENOENT') return grepFallback(pattern, target, ctx.cwd);
      return { output: err.stderr || String(e), isError: true };
    }
  },
});

async function grepFallback(pattern: string, target: string, cwd: string) {
  const re = new RegExp(pattern);
  const hits: string[] = [];
  // Like rg, follow a symlink given as the target but not ones found inside it (a link could lead to ~/.ssh).
  async function walk(p: string, top = false) {
    if (hits.length >= 200) return;
    const s = await (top ? stat(p) : lstat(p)).catch(() => undefined);
    if (!s || s.isSymbolicLink()) return;
    if (s.isDirectory()) {
      for (const e of await readdir(p)) if (!IGNORED.has(e)) await walk(join(p, e));
    } else if (s.size < 2_000_000) {
      const text = await readFile(p, 'utf8').catch(() => '');
      for (const [i, l] of text.split('\n').entries())
        if (re.test(l) && hits.length < 200) hits.push(`${relative(cwd, p)}:${i + 1}:${l.slice(0, 300)}`);
    }
  }
  await walk(target, true);
  return { output: hits.join('\n') || 'No matches.', summary: `${hits.length} matches` };
}
