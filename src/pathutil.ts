import { lstatSync, readlinkSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

/**
 * Path helpers shared by the tools, settings.ts and sandbox.ts. They sit below src/tools so that the settings and
 * sandbox layers can follow symlinks and compare paths without importing a tool module.
 */

/** A tool's path argument as a normalised absolute path: relative to cwd, `~` meaning HOME as it is right now. */
export function resolvePath(cwd: string, p: string): string {
  if (p === '~' || p.startsWith('~/')) p = join(homedir(), p.slice(1));
  return resolve(cwd, p);
}

/** True when `p` is `root` or below it, by name only. */
export const within = (root: string, p: string) => {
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
export const realRoot = (cwd: string) => realTarget(resolve(cwd)) ?? resolve(cwd);
