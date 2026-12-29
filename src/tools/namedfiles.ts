/**
 * The files a wildcard in a shell word matches (`cat .e*`, `*\/.env`), found by looking in the folders as the shell does,
 * so a secret file counts as read only where there is one (#550).
 */
import { type Dirent, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { realTarget } from '../pathutil';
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
function entries(folder: string): Dirent[] {
  try {
    return readdirSync(folder, { withFileTypes: true });
  } catch {
    return [];
  }
}

/** The folders in one that `**` goes into: none that is hidden, a link or node_modules. */
const foldersIn = (folder: string): string[] =>
  entries(folder)
    .filter((e) => e.isDirectory() && !e.name.startsWith('.') && e.name !== 'node_modules')
    .map((e) => join(folder, e.name));

/**
 * The files and folders `word` matches from `cwd`. A wildcard at the start of a name leaves hidden ones out, unless the
 * line turns that off (`hidden`). Undefined when there are too many folders to look in.
 */
export function filesNamed(word: string, cwd: string, hidden = false): NamedFile[] | undefined {
  const segments = word.split('/').filter(Boolean);
  let folders = [word.startsWith('/') ? '/' : resolve(cwd)];
  let looked = 0;
  for (const [i, segment] of segments.entries()) {
    const last = i === segments.length - 1;
    if (!WILDCARD.test(segment)) {
      folders = folders.map((folder) => join(folder, segment));
      continue;
    }
    looked += folders.length;
    if (looked > MAX_FOLDERS) return;
    if (segment === '**' && !last) {
      for (let next = folders.flatMap(foldersIn); next.length; next = next.flatMap(foldersIn)) {
        looked += next.length;
        if (looked > MAX_FOLDERS) return;
        folders = [...folders, ...next];
      }
      continue;
    }
    const pattern = steps(segment);
    const all = hidden || !WILDCARD.test(segment[0]);
    const found = folders.flatMap((folder) =>
      entries(folder)
        .filter((e) => (last || !e.isFile()) && (all || !e.name.startsWith('.')) && matches(pattern, e.name))
        .map((e) => ({ path: join(folder, e.name), isLink: e.isSymbolicLink() })),
    );
    if (last) return found;
    folders = found.map(({ path }) => path);
  }
  return folders.map((path) => ({ path }));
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
