import { planText } from '../util/mdtext';
import { writtenOut } from '../util/text';

/*
 * The preview an approval shows of a change: the engine's numbered diff (previewDiff in src/tools/edit.ts), as plain
 * text. Each client colours its lines by their sign, so a preview holds no colour codes to be shown as text.
 */

/** The tools whose preview is the numbered diff. Only theirs is read for signs, never a command. */
export const DIFF_TOOLS: ReadonlySet<string> = new Set(['edit_file', 'write_file']);

/** A line of a change, by its sign: added or removed. Undefined for any other line. */
export type DiffLineKind = 'add' | 'del';

/**
 * Whether a line of the numbered diff is added or removed. The sign is the one a single space after the line's number,
 * `  14 + code`; an unchanged line has three spaces there, so code that itself starts with + or - is not taken for a
 * change.
 */
export function diffLineKind(line: string): DiffLineKind | undefined {
  const sign = /^ *\d+ ([+-])(?: |$)/.exec(line)?.[1];
  if (sign === undefined) return undefined;
  return sign === '+' ? 'add' : 'del';
}

/**
 * A preview with what can't be seen in it written out. The content of a file and the words of a plan keep the joiners
 * that are part of their emoji and their Persian words; any other preview is a call's own words, of which every one
 * counts.
 */
export function shownPreview(tool: string, preview: string): string {
  if (tool === 'exit_plan') return planText(preview);
  return writtenOut(preview, { prose: DIFF_TOOLS.has(tool) });
}
