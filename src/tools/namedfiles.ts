/**
 * The files a wildcard in a shell word matches (`cat .e*`, `*\/.env`), found by looking in the folders as the shell does,
 * so a secret file counts as read only where there is one (#550).
 */
import { type Dirent, lstatSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { oncePerLook, realTarget } from '../pathutil';
import { isSecretFileName } from './sensitive';

/** One step of a pattern: a test for a single character, or any run of characters (`*`). */
type Step = ((char: string) => boolean) | 'any';

/** A bracket expression: `[ab]`, `[!a]`, `[]a]`, `[[:alpha:]]`. */
const BRACKETS = /^\[[!^]?\]?(?:\[:\w+:\]|[^\]])*\]/;

/** Characters that make a path segment a wildcard. */
export const WILDCARD = /[*?[]/;

/** A file or folder a word matches. `isLink` is unknown for a name that is written out after the wildcard (`*\/.env`). */
export interface NamedFile {
  path: string;
  isLink?: boolean;
}

/** The most folders looked in for one word. */
const MAX_FOLDERS = 2000;

/** zsh's `***\/`: a `**` that goes through links as well. */
export const THROUGH_LINKS = /(?:^|\/)\*{3,}\//;

/** The steps of a pattern. A bracket expression takes any character, so it can only match too much. */
function steps(pattern: string): Step[] {
  const found: Step[] = [];
  for (let rest = pattern; rest; ) {
    const brackets = BRACKETS.exec(rest)?.[0];
    const char = rest[0].toLowerCase();
    if (char === '*') found.push('any');
    else if (brackets || char === '?') found.push(() => true);
    else found.push((c) => c === char);
    rest = rest.slice(brackets?.length ?? 1);
  }
  return found;
}

/** Whether a file name matches one pattern of `find -name` or `grep --include`; braces count as any text. */
export const matchesName = (pattern: string, name: string): boolean => nameMatcher(pattern)(name);

/** The same for many names, with the pattern read once. */
export function nameMatcher(pattern: string): (name: string) => boolean {
  const read = steps(pattern.replace(/\{.*\}/, '*'));
  return (name) => matches(read, name);
}

/** Whether `name` matches, in any case. It goes back only to the last `*`, so a pattern of many stays fast. */
function matches(pattern: Step[], name: string): boolean {
  const chars = name.toLowerCase();
  let at = 0;
  let i = 0;
  let lastAny = -1;
  let resume = 0;
  while (i < chars.length) {
    const step = pattern[at];
    if (step === 'any') {
      lastAny = at++;
      resume = i;
    } else if (step?.(chars[i])) {
      at++;
      i++;
    } else if (lastAny >= 0) {
      at = lastAny + 1;
      i = ++resume;
    } else return false;
  }
  return pattern.slice(at).every((step) => step === 'any');
}

/** What is in a folder; nothing when it is no folder or can't be opened, as for the shell. */
const entries = (folder: string): Dirent[] =>
  oncePerLook(`entries ${folder}`, () => {
    try {
      return readdirSync(folder, { withFileTypes: true });
    } catch {
      return [];
    }
  });

/** Whether nothing is at `path`. What can't be looked at may be there. */
function isMissing(path: string): boolean {
  try {
    return !lstatSync(path, { throwIfNoEntry: false });
  } catch {
    return false;
  }
}

/** What `**` matches in one folder by a link, where a shell takes it for a plain `*` (the Mac's bash). */
const linksIn = (folder: string): string[] =>
  entries(folder)
    .filter((e) => e.isSymbolicLink() && !e.name.startsWith('.'))
    .map((e) => join(folder, e.name));

/** The folders in one that `**` goes into: none that is hidden, a link or node_modules. */
const foldersIn = (folder: string): string[] =>
  entries(folder)
    .filter((e) => e.isDirectory() && !e.name.startsWith('.') && e.name !== 'node_modules')
    .map((e) => join(folder, e.name));

/**
 * Whether a pattern is the folder above as well, as `.*`, `.?` and `.[.]` are in the Mac's bash. For that name a bracket
 * expression has to be read right: `.[!.]*` is the usual way to leave it out.
 */
function matchesAbove(segment: string): boolean {
  if (!segment.startsWith('.')) return false;
  const plain = segment.replace(/\[([!^]?)([^\]]*)\]/g, (_, not: string, chars: string) =>
    chars.includes('.') === !not ? '.' : 'x',
  );
  return matches(steps(plain), '..');
}

/** Where `..` leads from a folder: for a link, the folder above the one it leads to. */
function folderAbove(folder: string): string {
  const isLink = lstatSync(folder, { throwIfNoEntry: false })?.isSymbolicLink();
  return dirname((isLink && realTarget(folder)) || folder);
}

/**
 * The files and folders `word` matches from `cwd`. A wildcard at the start of a name leaves hidden ones out, unless the
 * line turns that off (`hidden`). Undefined when there are too many folders to look in, or links to go through, which
 * can lead anywhere (THROUGH_LINKS).
 */
export function filesNamed(word: string, cwd: string, hidden = false): NamedFile[] | undefined {
  if (THROUGH_LINKS.test(word)) return;
  const segments = word.split('/').filter(Boolean);
  const at = foldersNamed(segments.slice(0, -1), word.startsWith('/') ? '/' : resolve(cwd), hidden);
  const last = segments.at(-1);
  if (!at || last === undefined) return at?.folders.map((path) => ({ path }));
  if (WILDCARD.test(last)) {
    if (at.looked + at.folders.length > MAX_FOLDERS) return;
    return namedIn(at.folders, last, { hidden, isLast: true });
  }
  const named = at.folders.map((folder) => steppedInto(folder, last));
  // Behind a wildcard the name was never written as a path, so it only counts where there is one.
  return (segments.some((s) => WILDCARD.test(s)) ? named.filter((path) => !isMissing(path)) : named).map((path) => ({
    path,
  }));
}

/** The folder of this name in another, or the one above it. */
const steppedInto = (folder: string, name: string) => (name === '..' ? folderAbove(folder) : join(folder, name));

/** What one part of a pattern, with a wildcard, names in these folders. On the way (not `isLast`) files don't count. */
function namedIn(folders: string[], part: string, o: { hidden: boolean; isLast: boolean }): NamedFile[] {
  const pattern = steps(part);
  const all = o.hidden || !WILDCARD.test(part[0]);
  const found = folders.flatMap((folder) =>
    entries(folder)
      .filter((e) => (o.isLast || !e.isFile()) && (all || !e.name.startsWith('.')) && matches(pattern, e.name))
      .map((e) => ({ path: join(folder, e.name), isLink: e.isSymbolicLink() })),
  );
  const above = matchesAbove(part) ? folders.map(folderAbove) : [];
  return [...above.map((path) => ({ path })), ...found];
}

/** The folders that a pattern leads to, and how many were looked in for them. Undefined when those are too many. */
interface Folders {
  folders: string[];
  looked: number;
}

/** Those of the parts before the last one, from `start`. Kept for the look: a line can have hundreds of words that differ in the last alone. */
function foldersNamed(parts: string[], start: string, hidden: boolean): Folders | undefined {
  const part = parts.at(-1);
  if (part === undefined) return { folders: [start], looked: 0 };
  return oncePerLook(`folders ${JSON.stringify([parts, start, hidden])}`, () => {
    const before = foldersNamed(parts.slice(0, -1), start, hidden);
    if (!before) return;
    if (!WILDCARD.test(part)) return { ...before, folders: before.folders.map((folder) => steppedInto(folder, part)) };
    const looked = before.looked + before.folders.length;
    if (looked > MAX_FOLDERS) return;
    if (part === '**') return foldersBelow(before.folders, looked);
    return { folders: namedIn(before.folders, part, { hidden, isLast: false }).map(({ path }) => path), looked };
  });
}

/** What a `**` leads to: these folders, all below them, and the links in the first ones. */
function foldersBelow(top: string[], lookedBefore: number): Folders | undefined {
  let [folders, looked] = [top, lookedBefore];
  for (let next = top.flatMap(foldersIn); next.length; next = next.flatMap(foldersIn)) {
    looked += next.length;
    if (looked > MAX_FOLDERS) return;
    folders = [...folders, ...next];
  }
  return { folders: [...folders, ...top.flatMap(linksIn)], looked };
}

/** The most folders gone through to see whether one below holds a secret: a large project has fewer. */
const MAX_BELOW = 5000;

/** Which files holdsFile looks for. */
export interface SecretFiles {
  /** Also below the folder. */
  isDeep: boolean;
  /** Whether a file, or what a link leads to, is a secret one. */
  isSecret: (path: string) => boolean;
  /** Whether the command reads files of this name, and goes into folders of it. */
  isRead: (name: string, isFolder: boolean) => boolean;
  /** When to give up, on performance.now()'s clock. */
  until: number;
}

/**
 * Whether a folder has a file of a secret's name (isSecretFileName) or a link that `isSecret`, with `isDeep` also below it, hidden folders and
 * linked ones included. node_modules and .git aren't gone into. Undefined when that is too much to look through.
 */
export function holdsFile(folder: string, { isDeep, isSecret, isRead, until }: SecretFiles): boolean | undefined {
  const folders = new Set([folder]);
  for (const from of folders) {
    if (folders.size > MAX_BELOW || performance.now() > until) return;
    for (const e of entries(from)) {
      const path = join(from, e.name);
      const isLink = e.isSymbolicLink();
      if ((isLink || isSecretFileName(e.name)) && isRead(e.name, false) && isSecret(path)) return true;
      if (!isDeep || !isRead(e.name, true) || e.name === 'node_modules' || e.name === '.git') continue;
      if (e.isDirectory()) folders.add(path);
      else if (isLink) folders.add(realTarget(path) ?? path);
    }
  }
  return false;
}
