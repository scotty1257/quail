import { displayWidth, truncateEnd, truncateStart } from './graphemes';

/** Columns between groups in the status bar and the header: wide enough that each group reads on its own. */
export const GROUP_GAP = 4;

/** Columns between the header's parts. */
const HEADER_GAP = 3;

/** The header's wordmark, always shown. */
export const WORDMARK = 'quail';

/** A title shorter than this is left out rather than cut to a stub. */
const MIN_TITLE = 6;

/** A folder shorter than this (with its ellipsis) is left out. */
const MIN_FOLDER = 6;

/**
 * Which status-bar groups to show in `width` columns. Groups are separated by `gap`; an empty group (width 0) is never
 * shown and takes no gap. While the shown ones overflow, the lowest-priority group goes first (of two equal ones, the
 * later), so on a narrow terminal the details drop and the mode, model and warnings stay.
 */
export function fitGroups(widths: number[], priorities: number[], width: number, gap = GROUP_GAP): boolean[] {
  const keep = widths.map((w) => w > 0);
  const used = () => {
    const shown = widths.filter((_, i) => keep[i]);
    return shown.reduce((a, w) => a + w, 0) + gap * Math.max(0, shown.length - 1);
  };
  while (used() > width) {
    let drop = -1;
    for (let i = 0; i < widths.length; i++) if (keep[i] && (drop < 0 || priorities[i] <= priorities[drop])) drop = i;
    if (drop < 0) break;
    keep[drop] = false;
  }
  return keep;
}

/** The header's texts after fitting: an empty string is a part left out. */
export interface HeaderParts {
  title: string;
  folder: string;
  branch: string;
}

/**
 * Fit the header's parts into `width` columns: the wordmark, the session title, then (right-aligned) the folder and
 * the git branch. The title is cut first (from the end), then dropped; then the folder is cut from the start, so the
 * project's own name stays; the branch goes last.
 */
export function headerParts(o: HeaderParts & { width: number }): HeaderParts {
  const w = (s: string) => (s ? displayWidth(s) + HEADER_GAP : 0);
  const fixed = displayWidth(WORDMARK);
  let { title, folder, branch } = o;
  const over = () => fixed + w(title) + w(folder) + w(branch) - o.width;
  if (over() > 0 && title) {
    const room = displayWidth(title) - over();
    title = room >= MIN_TITLE ? truncateEnd(title, room) : '';
  }
  if (over() > 0 && folder) {
    const room = displayWidth(folder) - over();
    folder = room >= MIN_FOLDER ? truncateStart(folder, room) : '';
  }
  if (over() > 0 && branch) {
    const room = displayWidth(branch) - over();
    branch = room >= 3 ? truncateEnd(branch, room) : '';
  }
  return { title, folder, branch };
}

/** A token count for the status bar: 950, 12.4k, 120k, 1.3M. */
export function compactTokens(n: number): string {
  if (n < 1000) return String(Math.round(n));
  if (n < 100_000) return `${(n / 1000).toFixed(1).replace(/\.0$/, '')}k`;
  if (n < 1_000_000) return `${Math.round(n / 1000)}k`;
  return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
}
