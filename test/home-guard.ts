import { lstatSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { configDir, dataDir } from '../src/paths';

/** What a tree looked like: each path under the roots mapped to its mtime and size (a missing root maps to nothing). */
export type TreeSnapshot = Map<string, string>;

/**
 * The developer's real quail folders, worked out in the vitest main process before any setup file swaps HOME: the
 * default ~/.config/quail and ~/.local/share/quail, plus wherever QUAIL_* or XDG_* point them in this shell.
 */
export function realQuailDirs(): string[] {
  const home = homedir();
  return [...new Set([join(home, '.config', 'quail'), join(home, '.local', 'share', 'quail'), configDir(), dataDir()])];
}

/**
 * Every file and directory under the roots with its mtime and size. A directory's mtime changes when an entry is
 * added, removed or renamed, and a file's when it is written, so comparing two snapshots finds any write.
 * Symlinks are recorded, not followed.
 */
export function snapshotTrees(roots: string[]): TreeSnapshot {
  const out: TreeSnapshot = new Map();
  const visit = (p: string) => {
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(p);
    } catch {
      return; // missing, or gone while walking
    }
    out.set(p, `${st.mtimeMs}:${st.size}`);
    if (!st.isDirectory()) return;
    let names: string[] = [];
    try {
      names = readdirSync(p);
    } catch {
      return;
    }
    for (const n of names) visit(join(p, n));
  };
  for (const r of roots) visit(r);
  return out;
}

/** The paths that were created, changed or removed between two snapshots, sorted, each with what happened. */
export function changedPaths(before: TreeSnapshot, after: TreeSnapshot): string[] {
  const changes: string[] = [];
  for (const [p, v] of after) {
    const was = before.get(p);
    if (was === undefined) changes.push(`created  ${p}`);
    else if (was !== v) changes.push(`modified ${p}`);
  }
  for (const p of before.keys()) if (!after.has(p)) changes.push(`removed  ${p}`);
  return changes.sort((a, b) => a.slice(9).localeCompare(b.slice(9)));
}
