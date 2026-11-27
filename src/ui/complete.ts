import { basename } from 'node:path';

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

/** Score a fuzzy match of `q` in `path`: lower is better, undefined = no match. */
export function fuzzyScore(q: string, path: string): number | undefined {
  const query = q.toLowerCase();
  const p = path.toLowerCase();
  const base = basename(p);
  if (!query) return path.split('/').length * 10 + path.length / 100;
  if (base.startsWith(query)) return 0 + p.length / 1000;
  if (base.includes(query)) return 1 + p.length / 1000;
  if (p.startsWith(query)) return 2 + p.length / 1000;
  if (p.includes(query)) return 3 + p.length / 1000;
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
  return i === query.length ? 4 + gaps + p.length / 1000 : undefined;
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
 * Completion for the token at the cursor: slash commands at the start of the input,
 * `@path` mentions anywhere.
 */
export function complete(
  value: string,
  cursor: number,
  commands: [string, string][],
  paths: string[],
  limit = 8,
): Completion | undefined {
  const before = value.slice(0, cursor);
  if (/^\/\S*$/.test(before) && !value.slice(cursor).match(/^\S/)) {
    const items = commands
      .filter(([c]) => c.startsWith(before.toLowerCase()))
      .map(([c, d]) => ({ value: c + ' ', label: c, hint: d }));
    return items.length ? { start: 0, end: cursor, items: items.slice(0, 10) } : undefined;
  }
  const m = before.match(/(?:^|\s)@((?:[^\s\\]|\\ )*)$/);
  if (!m) return;
  const q = m[1].replace(/\\ /g, ' ');
  const start = cursor - m[1].length - 1;
  const ranked = paths
    .map((p) => ({ p, s: fuzzyScore(q, p) }))
    .filter((x): x is { p: string; s: number } => x.s !== undefined)
    .sort((a, b) => a.s - b.s)
    .slice(0, limit);
  if (!ranked.length) return;
  return {
    start,
    end: cursor,
    items: ranked.map(({ p }) => ({
      value: `@${p.replace(/ /g, '\\ ')}${p.endsWith('/') ? '' : ' '}`,
      label: `@${p}`,
    })),
  };
}
