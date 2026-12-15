import { execFileSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';

/** Paths offered for @mentions: git's file list, or a shallow walk outside a repository. */
export function listMentionPaths(cwd: string): string[] {
  try {
    const out = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
      maxBuffer: 50_000_000,
    });
    // -z: git otherwise quotes a name with non-ASCII letters as "caf\303\251-notes.md", quotes included.
    const files = out.split('\0').filter(Boolean);
    if (files.length) return withDirs(files.slice(0, 20000));
  } catch {}
  const out: string[] = [];
  const walk = (dir: string, prefix: string, depth: number) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (out.length > 3000 || e.name.startsWith('.') || e.name === 'node_modules') continue;
      const rel = prefix + e.name;
      out.push(e.isDirectory() ? rel + '/' : rel);
      if (e.isDirectory() && depth > 1) walk(join(dir, e.name), rel + '/', depth - 1);
    }
  };
  walk(cwd, '', 2);
  return out;
}

/** Files plus the directories that contain them. */
export function withDirs(files: string[]): string[] {
  const dirs = new Set<string>();
  for (const f of files) {
    const parts = f.split('/');
    for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join('/') + '/');
  }
  return [...files, ...dirs];
}

/**
 * The paths in `cwd` that start with `prefix` (case ignored), at most `limit`, for a client's @-mention menu. The
 * list is relative to `cwd` and comes from git or a shallow walk of it, so nothing outside is ever listed; a prefix
 * that tries to leave (absolute, or with a `..` segment) gets nothing rather than a filtered guess.
 */
export function completePaths(paths: string[], prefix: string, limit = 50): string[] {
  if (prefix.startsWith('/') || prefix.startsWith('~') || prefix.split('/').includes('..')) return [];
  const want = prefix.toLowerCase();
  return paths.filter((p) => p.toLowerCase().startsWith(want)).slice(0, limit);
}

/** How long a folder's file list is reused before it is listed again: new files show up within this long. */
const MENTION_PATHS_TTL_MS = 10_000;

const sameList = (a: string[], b: string[]) => a.length === b.length && a.every((p, i) => p === b[i]);

/**
 * The @mention file list per folder, listed at most once per `ttlMs`. Every keystroke (and every spinner tick
 * while the menu is open) asks for it, and `git ls-files` in a big repository takes tens of milliseconds. A
 * re-listing that finds the same files returns the same array, so the ranking memo in `createCompleter` holds.
 */
export function createPathCache(list = listMentionPaths, ttlMs = MENTION_PATHS_TTL_MS, now = Date.now) {
  const cache = new Map<string, { paths: string[]; at: number }>();
  return (cwd: string): string[] => {
    const hit = cache.get(cwd);
    if (hit && now() - hit.at < ttlMs) return hit.paths;
    const fresh = list(cwd);
    const paths = hit && sameList(hit.paths, fresh) ? hit.paths : fresh;
    cache.set(cwd, { paths, at: now() });
    return paths;
  };
}
