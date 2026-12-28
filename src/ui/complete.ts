import { mentionRank } from '../interaction/mentionpaths';
import { fromFolder, mentionText, typedInFolder, unescaped } from '../interaction/mentiontext';
import { folded } from '../store/match';
import { isQuoted } from '../util/mdtext';

export interface Suggestion {
  /** Text that replaces the token. */
  value: string;
  label: string;
  hint?: string;
}

export interface Completion {
  /** Where the token being completed starts in the input. */
  start: number;
  end: number;
  items: Suggestion[];
}

/**
 * Score a fuzzy match of `q` in `path`: lower is better, undefined = no match. What names the path comes first, as the
 * page's menu ranks it (mentionRank), the shorter path before the longer; then its letters in order with gaps.
 */
export function fuzzyScore(q: string, path: string): number | undefined {
  const query = folded(q);
  const p = folded(path);
  if (!query) return path.split('/').length * 10 + path.length / 100;
  const rank = mentionRank(query, p);
  if (rank !== undefined) return rank + p.length / 1000;
  // Subsequence: every character in order.
  let i = 0;
  let gaps = 0;
  let last = -1;
  for (let k = 0; k < p.length && i < query.length; k++) {
    if (p[k] === query[i]) {
      if (last >= 0 && k !== last + 1) gaps++;
      last = k;
      i++;
    }
  }
  return i === query.length ? 5 + gaps + p.length / 1000 : undefined;
}

/**
 * The slash commands matching what's typed (`/` included), best first: names starting with it, then names
 * containing it, then commands whose help text contains it (so `/switch` finds `/mode`). Each group keeps the
 * commands' own order. A single letter only matches prefixes, since nearly every name and help line contains it.
 */
export function rankCommands(typed: string, commands: [string, string][]): [string, string][] {
  const prefix = typed.toLowerCase();
  const text = prefix.replace(/^\//, '');
  const starts = commands.filter(([c]) => c.toLowerCase().startsWith(prefix));
  if (text.length < 2) return starts;
  const seen = new Set(starts);
  const named = commands.filter((cmd) => !seen.has(cmd) && cmd[0].toLowerCase().includes(text));
  for (const cmd of named) seen.add(cmd);
  const helped = commands.filter((cmd) => !seen.has(cmd) && cmd[1].toLowerCase().includes(text));
  return [...starts, ...named, ...helped];
}

export { withDirs } from '../interaction/mentionpaths';

/** Ranked queries kept per path list; typing and backspacing within one mention stays well under this. */
const RANK_MEMO = 64;

/**
 * A completer whose `@path` ranking is memoised. The input calls it on every render (each keystroke, and each
 * spinner tick while a reply streams), and scoring 20,000 paths every time made typing lag. Rankings are cached
 * per query for the current path list (a new array clears them), and a longer query only scores the paths a
 * shorter one matched: whatever matches `abc` as a subsequence also matches `ab`. `score` is injectable so a test
 * can count the work.
 */
export function createCompleter(score: typeof fuzzyScore = fuzzyScore) {
  let memoPaths: string[] | undefined;
  // Per query: the indices of the matching paths in their original order (so ties sort as before), and the
  // ranked paths.
  const memo = new Map<string, { matches: number[]; ranked: string[] }>();

  const candidates = (q: string, paths: string[]): Iterable<number> => {
    for (let k = q.length - 1; k >= 0; k--) {
      const hit = memo.get(q.slice(0, k));
      if (hit) return hit.matches;
    }
    return paths.keys();
  };

  const rank = (q: string, paths: string[]): string[] => {
    if (paths !== memoPaths) {
      memoPaths = paths;
      memo.clear();
    }
    const hit = memo.get(q);
    if (hit) return hit.ranked;
    const scored: { i: number; s: number }[] = [];
    for (const i of candidates(q, paths)) {
      const s = score(q, paths[i]);
      if (s !== undefined) scored.push({ i, s });
    }
    const matches = scored.map((x) => x.i);
    const ranked = scored.sort((a, b) => a.s - b.s).map((x) => paths[x.i]);
    if (memo.size >= RANK_MEMO) memo.clear();
    memo.set(q, { matches, ranked });
    return ranked;
  };

  /**
   * Completion for the token at the cursor: slash commands at the start of the input, `@path` mentions anywhere but on a
   * quote line, where none is read.
   */
  return function complete(
    value: string,
    cursor: number,
    commands: [string, string][],
    paths: string[],
    limit = 8,
  ): Completion | undefined {
    const before = value.slice(0, cursor);
    if (/^\/\S*$/.test(before) && !value.slice(cursor).match(/^\S/)) {
      const items = rankCommands(before, commands).map(([c, d]) => ({ value: c + ' ', label: c, hint: d }));
      return items.length ? { start: 0, end: cursor, items } : undefined;
    }
    // ASCII whitespace only ends the token: a name may hold U+202F, as a macOS screenshot's does.
    const m = before.match(/(?:^|[ \t\n\r\f\v])@((?:[^ \t\n\r\f\v\\]|\\.)*)$/);
    if (!m || isQuoted(value, cursor)) return;
    // Folded, so that an accent typed after its letter is not looked for among what the letter alone found.
    const q = folded(typedInFolder(unescaped(m[1])));
    const start = cursor - m[1].length - 1;
    const ranked = rank(q, paths).slice(0, limit);
    if (!ranked.length) return;
    return {
      start,
      end: cursor,
      items: ranked.map((p) => ({
        value: mentionText(fromFolder(p)),
        label: `@${p}`,
      })),
    };
  };
}

/** The shared completer (see `createCompleter`). */
export const complete = createCompleter();
