/**
 * Zeroes the memory that ghostty gives back, since it takes new memory for zeroed and its allocator hands a freed block
 * out again as it was: the rows of a page that outgrew its room (styles.ts) turned up in a later one.
 *
 * Nothing says when a block is freed. But the library exports its allocator, for passing strings in, and that takes
 * the block freed last first. So the free blocks of each size a page can have are taken, zeroed and given back.
 */

import { JOINS } from './clusters';

/** What is written to and sized of ghostty's terminal. */
interface Grid {
  write(data: string | Uint8Array): void;
  resize(cols: number, rows: number): void;
  getScrollbackLength(): number;
}

/** What is used of the library's exports. */
export interface Allocator {
  readonly memory: WebAssembly.Memory;
  ghostty_wasm_alloc_u8_array(bytes: number): number;
  ghostty_wasm_free_u8_array(at: number, bytes: number): void;
}

/** The sizes of block a page that outgrew its room is in: it starts with the first and doubles. */
const SIZES = [1 << 20, 1 << 21, 1 << 22, 1 << 23];
/** The allocator keeps a few bytes at a block's end for itself. No page reaches that far. */
const RESERVED = 16;

/**
 * Returns the function to call between two writes, with no more output in between than can free a block once. It keeps
 * one free block of a size, and starts on a size once a page has had the one before, so most terminals keep 3 MB.
 */
export function zeroFreed(wasm: Allocator): () => void {
  /** The first free block of each size when last looked. Another one there now means that a page took it. */
  const first: number[] = [];
  let sizes = 1;

  /** Zeroes the free blocks of a size, and returns the first and how many were not zero. */
  const clean = (size: number): { at: number; zeroed: number } => {
    const bytes = size - RESERVED;
    const taken: number[] = [];
    let zeroed = 0;
    for (;;) {
      const end = wasm.memory.buffer.byteLength;
      const at = wasm.ghostty_wasm_alloc_u8_array(bytes);
      if (at === 0) break;
      taken.push(at);
      // Memory that was never used is zeroed, and so are all blocks below one that this has zeroed before: a page
      // starts with where its first row is, never 0.
      if (at >= end || !new Uint32Array(wasm.memory.buffer, at, 4).some(Boolean)) break;
      new Uint8Array(wasm.memory.buffer, at, bytes).fill(0);
      zeroed++;
    }
    for (const at of [...taken].reverse()) wasm.ghostty_wasm_free_u8_array(at, bytes);
    return { at: taken[0] ?? 0, zeroed };
  };

  return () => {
    for (let i = 0; i < sizes; i++) {
      const { at, zeroed } = clean(SIZES[i]);
      const used = zeroed > 0 || (first[i] !== undefined && first[i] !== at);
      if (used) sizes = Math.min(Math.max(sizes, i + 2), SIZES.length);
      first[i] = at;
    }
  };
}

/**
 * Has a terminal's freed memory zeroed after each write that can have freed some, by standing in for its `write` and
 * its `resize`. That starts once the function returned is called: before a page outgrows its room, nothing is freed.
 * The writes must be short: a row or less at a time (piecesOf in history.ts).
 */
export function zeroAsWritten(grid: Grid, wasm: Allocator): () => void {
  const write = grid.write.bind(grid);
  const resize = grid.resize.bind(grid);
  let zero: (() => void) | undefined;
  let kept = 0;
  grid.write = (data) => {
    write(data);
    if (!zero) return;
    // Only a style, a link or an accent makes a page outgrow its room, and the oldest page goes when there are too many
    // rows.
    const before = kept;
    kept = grid.getScrollbackLength();
    if (kept < before || typeof data !== 'string' || data.includes('\x1b') || JOINS.test(data)) zero();
  };
  grid.resize = (cols, rows) => {
    resize(cols, rows);
    zero?.();
  };
  return () => {
    zero ??= zeroFreed(wasm);
    zero();
  };
}
