import type { Letter, MockupSummary } from '../../../src/mockup/limits';

/**
 * The Mockups pane's sizes, as plain maths a test can call: how far a version is scaled to fit the pane, and how the
 * Compare overlay lays a set's versions out side by side. A version is always drawn at its own width (390, 820 or
 * 1280 CSS pixels) and scaled down as a whole, so what the owner sees is laid out as the model meant it.
 */

/**
 * Below this, a version side by side with others is too small to read, so Compare puts fewer in a row. 0.35 of a
 * 1280 px desktop page is 448 px, about the side column's width, where 14 px text is still legible as shapes.
 */
export const MIN_COMPARE_SCALE = 0.35;

/** The space between versions in Compare, in CSS pixels. */
export const COMPARE_GAP = 16;

/** How far a version `versionWidth` wide is scaled to fit `available` pixels: never up, never below zero. */
export function paneScale(versionWidth: number, available: number): number {
  if (!(versionWidth > 0)) return 1;
  if (!(available > 0)) return 0;
  return Math.min(1, available / versionWidth);
}

/**
 * The size on screen, in whole pixels, of a page `width` × `height` drawn at `scale`. Never 0 either way: a browser
 * doesn't run animation frames in a frame that shows nothing, and a mockup's shell waits for one before it says how
 * tall its page is. The frame starts 1 px tall, which rounds to 0 below half size.
 */
export function boxSize(width: number, height: number, scale: number): { width: number; height: number } {
  const pixels = (length: number) => Math.max(1, Math.round(length * scale));
  return { width: pixels(width), height: pixels(height) };
}

/** A scale as the pane shows it: 0.375 → '38%'. */
export function scaleLabel(scale: number): string {
  return `${Math.round(scale * 100)}%`;
}

/**
 * How Compare lays out versions of these widths in `available` pixels: as many to a row as stay at MIN_COMPARE_SCALE
 * or above, at one scale for all of them, so they compare like for like. A row is sized by its widest versions, so
 * every row fits. When even one to a row would be under the minimum, it is one to a row, as large as fits.
 */
export function compareLayout(
  widths: number[],
  available: number,
  gap = COMPARE_GAP,
): { perRow: number; scale: number } {
  const widest = [...widths].filter((w) => w > 0).sort((a, b) => b - a);
  if (!widest.length) return { perRow: 1, scale: 1 };
  for (let perRow = widest.length; perRow >= 1; perRow -= 1) {
    const row = widest.slice(0, perRow).reduce((sum, w) => sum + w, 0);
    const scale = paneScale(row, available - gap * (perRow - 1));
    if (scale >= MIN_COMPARE_SCALE) return { perRow, scale };
  }
  return { perRow: 1, scale: paneScale(widest[0], available) };
}

type SummarySet = MockupSummary['sets'][number];

/**
 * The set and version the pane shows: the one the owner chose in this pane, else the summary's open one, else the
 * newest set's last version; undefined with no sets. A choice whose set or letter has gone falls back the same way,
 * so a removed version never leaves the pane blank.
 */
export function shownVersion(
  summary: MockupSummary | undefined,
  chosen: { set: string; letter: Letter } | null | undefined,
): { set: SummarySet; letter: Letter } | undefined {
  if (!summary?.sets.length) return undefined;
  for (const want of [chosen, summary.open]) {
    const set = want && summary.sets.find((s) => s.name === want.set);
    if (set && want && set.versions.some((v) => v.letter === want.letter)) return { set, letter: want.letter };
  }
  const set = summary.sets.findLast((s) => s.versions.length > 0);
  const last = set?.versions.at(-1);
  return set && last ? { set, letter: last.letter } : undefined;
}

/**
 * Whether a key closes Compare: Escape, as web/src/dismiss.ts reads it. It stands down when something nearer the key
 * has claimed it with preventDefault (a menu, the composer), and when it ends an input method's composition.
 */
export function closesCompare(e: { key: string; defaultPrevented: boolean; isComposing: boolean }): boolean {
  return e.key === 'Escape' && !e.defaultPrevented && !e.isComposing;
}

/**
 * Gives focus back to what had it when Compare opened (its Compare button), so the keyboard carries on where it was;
 * nothing when that is gone from the page or can't take focus.
 */
export function focusBack(previous: { isConnected?: boolean; focus?: () => void } | null): void {
  if (previous?.isConnected && typeof previous.focus === 'function') previous.focus();
}
