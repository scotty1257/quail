import { lstatSync, readlinkSync, realpathSync, statSync } from 'node:fs';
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
 * worked out (a symlink loop, a folder quail can't read, a system prefix), which callers treat as unsafe. The native
 * realpath also gives the on-disk case on macOS, so `.GIT/hooks` comes back as `.git/hooks` when that folder exists.
 */
export function realTarget(abs: string): string | undefined {
  return oncePerLook(`real ${abs}`, () => followLinks(abs, 0));
}

/** What was worked out from the disk so far, by what it says about which path, while inOneLook runs. */
let look: Map<string, unknown> | undefined;

/**
 * What `judge` returns, with the disk looked at once: what oncePerLook has worked out holds until it does. Every word
 * of a command is compared with every secret location, and so is every call that has already run. Nothing is kept after
 * it. A call that is yet to run gets a look of its own that starts when it is judged, since it must see a symlink made
 * a moment ago. `judge` can't wait for anything (nor return a promise): the look ends when it returns.
 */
export function inOneLook<T>(judge: () => T extends PromiseLike<unknown> ? never : T): T {
  if (look) return judge();
  look = new Map();
  try {
    return judge();
  } finally {
    look = undefined;
  }
}

/** `compute()`, or in one look what it gave the first time for `key`, which names all it depends on but the disk. */
export function oncePerLook<T>(key: string, compute: () => T): T {
  if (!look) return compute();
  if (!look.has(key)) look.set(key, compute());
  return look.get(key) as T;
}

/** Where macOS shows its data volume a second time, besides the folders everyone knows (/Users, /private). */
const DATA_VOLUME = '/System/Volumes/Data';

/** Names at the top of the disk that macOS reads as an instruction for the rest of the path, not as a folder. */
const SYSTEM_PREFIX = /^\/\.(?:nofollow|resolve|vol|file)(?:\/|$)/i;

/**
 * What realpath gave for an existing path, as every other check writes it. On a Mac one file can have two real paths,
 * and a rule for a folder has to hold for both, so the usual one is taken when it leads to the same file.
 */
function usualPath(real: string): string {
  if (!real.startsWith(DATA_VOLUME + sep)) return real;
  const usual = real.slice(DATA_VOLUME.length);
  try {
    const [a, b] = [statSync(real), statSync(usual)];
    return a.dev === b.dev && a.ino === b.ino ? usual : real;
  } catch {
    return real;
  }
}

/** realTarget's answer from the disk; `hops` counts the dangling symlinks followed on the way. */
function followLinks(abs: string, hops: number): string | undefined {
  if (hops > 40) return; // the kernel's own symlink limit is about this
  const rest: string[] = [];
  let p = abs;
  for (;;) {
    try {
      const found = join(usualPath(realpathSync.native(p)), ...rest);
      return SYSTEM_PREFIX.test(found) ? undefined : found;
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
        return followLinks(join(link, ...rest), hops + 1);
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

/** Where `abs` itself is, by the real path of its folder: for a link not where it leads. */
export const placeOf = (abs: string): string => join(realTarget(dirname(abs)) ?? dirname(abs), basename(abs));

/** Where a link leads as it is written, or undefined for anything else. */
function linkText(abs: string): string | undefined {
  try {
    return lstatSync(abs, { throwIfNoEntry: false })?.isSymbolicLink() ? readlinkSync(abs) : undefined;
  } catch {
    return;
  }
}

/**
 * What decides where `abs` leads, besides the folders above it: each link it goes through, by its place (placeOf), since
 * a link may lead to another and so may the folder it is in, and each folder that a `..` in the text of a link leaves
 * again. Another link or folder in the place of any of them leads elsewhere, so a rule for a file has to hold for them.
 */
export function onTheWay(abs: string): { links: string[]; folders: string[] } {
  const links = new Set<string>();
  const folders = new Set<string>();
  const rest = abs.split(sep);
  let at: string = sep;
  // As the kernel does, up to its limit: one name at a time, with the text of a link put in its place.
  for (let hops = 0; rest.length && hops <= 40; ) {
    const name = rest.shift() ?? '';
    const next = join(at, name);
    const text = linkText(next);
    if (text === undefined) {
      if (name === '..') folders.add(realTarget(at) ?? at);
      at = next;
      continue;
    }
    hops++;
    links.add(placeOf(next));
    rest.unshift(...text.split(sep));
    if (isAbsolute(text)) at = sep;
  }
  return { links: [...links], folders: [...folders] };
}

/**
 * Why quail writes nothing at `path`, an absolute one without links in it as far as quail knew: a sentence for the owner
 * that names the link which is there now, or on the way there. Undefined when there is none.
 */
export function linkProblem(path: string): string | undefined {
  if (realTarget(path) === path) return undefined;
  const [link] = onTheWay(path).links;
  // A loop, or a folder that is closed to quail.
  if (!link) return `quail can't tell where ${path} is`;
  return `${link} is a link. quail writes nothing through one, as a command may have put it there: put a real file or folder in its place`;
}

/** The project root's real path (temp dirs on macOS are under /var, a symlink to /private/var). */
export const realRoot = (cwd: string) => realTarget(resolve(cwd)) ?? resolve(cwd);
