/** The number of colours the browser's stepped gradient uses. */
export const BANDS = 10;

/**
 * Which of the n cyclic bands gradient position t falls in. The browser's stepped gradient colours a character with
 * the class `tw-<bandIndex>`, whose `--tw-N` token in astryx.css is `bands(twilight, 10)` from src/art/colour.ts.
 */
export const bandIndex = (t: number, n = BANDS): number => Math.floor((((t % 1) + 1) % 1) * n) % n;
