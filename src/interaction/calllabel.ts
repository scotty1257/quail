import { withoutReversal, writtenOut } from '../util/text';

/** The tools that run or change something, which an approval card shows whole before they do. */
const WRITTEN_OUT: ReadonlySet<string> = new Set(['run_command', 'edit_file', 'write_file']);

/**
 * A call's label as its row shows it, in the terminal, on the page and in `quail -p`. A command that ran and a file
 * that was changed read as they did on the card that asked: what can't be seen is written out, so the row leaves
 * nothing out of what was done. Any other call names a search, a page or a place in words, so only the marks that
 * turn the reading direction round are taken out. The label itself stays as it is, for matching a call to its output.
 */
export function callLabel(tool: string, label: string): string {
  return WRITTEN_OUT.has(tool) ? writtenOut(label) : withoutReversal(label);
}
