/**
 * Lines drawn in braille dots, two across and four down a cell, for the finance card's chart and the graph card.
 */

/** The bit of each dot in a braille cell, by its row and then its column, counted from U+2800. */
const DOT_BITS = [
  [0x01, 0x08],
  [0x02, 0x10],
  [0x04, 0x20],
  [0x40, 0x80],
];

/** A cell's dots as its character. An empty one is a space: some fonts draw the blank pattern as eight hollow dots. */
export const brailleCell = (bits: number): string => (bits ? String.fromCodePoint(0x2800 + bits) : ' ');

/** The dots of `rows` rows of `width` cells, each cell as its bits. */
export class DotGrid {
  readonly cells: number[][];

  constructor(width: number, rows: number) {
    this.cells = Array.from({ length: rows }, () => new Array<number>(width).fill(0));
  }

  /** A line between two dots, both inside the grid, counted from its top left. */
  line(x0: number, y0: number, x1: number, y1: number): void {
    const steps = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0), 1);
    for (let s = 0; s <= steps; s++)
      this.dot(Math.round(x0 + ((x1 - x0) * s) / steps), Math.round(y0 + ((y1 - y0) * s) / steps));
  }

  private dot(x: number, y: number): void {
    this.cells[y >> 2][x >> 1] |= DOT_BITS[y & 3][x & 1];
  }
}
