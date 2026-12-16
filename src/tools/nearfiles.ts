import { join, relative, sep } from 'node:path';
import { resolvePath } from '../pathutil';
import { projectFiles } from '../repo/project';

/**
 * Project files a missing path probably meant. Small models guess paths by convention (`src/utils.ts` when the file is
 * `src/lib/utils.ts`), and a bare "File not found" costs them a listing step or a give-up, so the error names these.
 */

/** Files in another folder with the same basename rank first; a typo in the name needs the same folder. */
const TYPO_DISTANCE = 2;

/** The Levenshtein distance between two strings: the fewest single-character inserts, deletes and replaces. */
function editDistance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + cost);
    }
    row = next;
  }
  return row[b.length];
}

const baseName = (p: string) => p.slice(p.lastIndexOf('/') + 1);
const dirName = (p: string) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');

/** Shorter paths first, then alphabetical, so the likeliest file is the first one the model sees. */
const byLengthThenName = (a: string, b: string) => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0);

/**
 * Up to `limit` entries of `files` that `wanted` probably meant. Same basename in any folder comes first (the model
 * got the folder wrong); then, in the same folder only, a basename within a couple of edits (a typo). `wanted` itself
 * and duplicates are never returned. Pure, so the rule can be tested without a disk.
 */
export function similarFiles(wanted: string, files: string[], limit = 5): string[] {
  const name = baseName(wanted);
  const folder = dirName(wanted);
  const candidates = [...new Set(files)].filter((f) => f !== wanted).sort(byLengthThenName);
  const sameName = candidates.filter((f) => baseName(f) === name);
  const typo = candidates.filter(
    (f) => baseName(f) !== name && dirName(f) === folder && editDistance(baseName(f), name) <= TYPO_DISTANCE,
  );
  return [...sameName, ...typo].slice(0, limit);
}

/**
 * The sentence an error appends when `path` is missing: ` Did you mean: a, b?`, or '' when there is nothing to name.
 * Only files inside the project are named, and never one a deny or ask rule covers (ctx.readBlocked), so the hint
 * can't point the model at a file it isn't allowed to read. A path outside the project gets no hint at all.
 */
export function notFoundHint(
  path: string,
  ctx: { cwd: string; readBlocked?: (tool: string, abs: string) => boolean },
): string {
  const abs = resolvePath(ctx.cwd, path);
  if (!abs.startsWith(`${ctx.cwd}/`)) return '';
  const wanted = relative(ctx.cwd, abs).split(sep).join('/');
  // Rank first and check the rules only on the ranked few: a big repo has thousands of files.
  const names = similarFiles(wanted, projectFiles(ctx.cwd), Number.POSITIVE_INFINITY)
    .filter((f) => !ctx.readBlocked?.('read_file', join(ctx.cwd, f)))
    .slice(0, 5);
  return names.length ? ` Did you mean: ${names.join(', ')}?` : '';
}
