import { nameInOneLine } from '../../src/util/text';

/**
 * The logic of a Markdown document window in the desktop app, kept out of the React view so a test can call it.
 */

/** The text as the editor holds it and as it was last read from or saved to disk. */
export interface DocumentText {
  saved: string;
  text: string;
}

/** Whether the editor holds changes that aren't on disk yet. */
export function documentView(d: DocumentText): { edited: boolean } {
  return { edited: d.text !== d.saved };
}

/** The window's title: the file name, as a Mac document window shows it, marked while it has unsaved changes. */
export function documentTitle(path: string, edited: boolean): string {
  const name = nameInOneLine(path.slice(path.lastIndexOf('/') + 1) || path);
  return edited ? `${name} — Edited` : name;
}

/** The narrowest window, in CSS pixels, that shows the editor beside the preview rather than alone. */
export const SPLIT_MIN_WIDTH = 900;

/** Editing on a wide window puts the editor beside the live preview; on a narrow one the editor fills the window. */
export function splitMode(width: number): 'split' | 'stacked' {
  return width >= SPLIT_MIN_WIDTH ? 'split' : 'stacked';
}
