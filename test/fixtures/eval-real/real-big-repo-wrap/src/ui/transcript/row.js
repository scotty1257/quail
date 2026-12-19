import { commandLabel } from './label.js';

/** A shell step's rows in the transcript: "$ " and the command's first line, the rest indented under it. */
export function commandRow(command, width) {
  return commandLabel(command, width - 2)
    .map((line, i) => `${i === 0 ? '$ ' : '  '}${line}`)
    .join('\n');
}
