import { unseenIn, withoutReversal, writtenOut } from '../util/text';

/** The tools that run or change something, which an approval card shows whole before they do. */
const WRITTEN_OUT: ReadonlySet<string> = new Set(['run_command', 'edit_file', 'write_file']);

/** Whether a tool's label is what ran or what was changed (a command, a path) rather than words about a call. */
export const showsWhole = (tool: string): boolean => WRITTEN_OUT.has(tool);

/**
 * A call's label as its row shows it, in the terminal, on the page and in `quail -p`. A command that ran and a file
 * that was changed read as they did on the card that asked: what can't be seen is written out, so the row leaves
 * nothing out of what was done. Any other call names a search, a page or a place in words, so only the marks that
 * turn the reading direction round are taken out. The label itself stays as it is, for matching a call to its output.
 */
export function callLabel(tool: string, label: string): string {
  return showsWhole(tool) ? writtenOut(label) : withoutReversal(label);
}

/**
 * What the box a command is edited in says when the command holds characters that don't show there: the card above
 * writes them out, but the box has to hold the command itself. Undefined when there are none.
 */
export function unseenNote(command: string): string | undefined {
  const unseen = unseenIn(command);
  return unseen.length ? `This command holds characters that don’t show: ${unseen.join(', ')}` : undefined;
}
