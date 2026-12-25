/**
 * The files a wildcard in a shell word matches (`cat .e*`, `*\/.env`), found by looking in the folders as the shell does,
 * so a secret file counts as read only where there is one (#550).
 */
import { type Dirent, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

/** One step of a pattern: a test for a single character, or any run of characters (`*`). */
type Step = ((char: string) => boolean) | 'any';

/** A bracket expression: `[ab]`, `[!a]`, `[]a]`, `[[:alpha:]]`. */
const BRACKETS = /^\[[!^]?\]?(?:\[:\w+:\]|[^\]])*\]/;

/** Characters that make a path segment a wildcard. */
const WILDCARD = /[*?[]/;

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
