import { displayAlone } from '../util/text';

/*
 * What quail's commands print themselves, with no Ink in between. A line can hold the words of a server, a web page,
 * a file or a model, so each is made safe for the terminal here, whole and after its colours, and leaves no style on
 * behind it: the last thing done to it (displayAlone).
 */

/** Prints a line. */
export function say(line = ''): void {
  console.log(displayAlone(line));
}

/** Prints a line on stderr: what quail says about its own work, apart from what a command was asked for. */
export function note(line: string): void {
  process.stderr.write(`${displayAlone(line)}\n`);
}

/** Draws a progress line on stderr over the one before it. The line stays open for the next one. */
export function redraw(line: string): void {
  process.stderr.write(`\r\x1b[2K${displayAlone(line)}`);
}

/**
 * Writes what a command was asked for: an answer, an export. A terminal gets it with nothing in it to act on, also
 * when it comes in pieces; a pipe gets it as it is, since a program reads it there.
 */
export function print(stream: NodeJS.WriteStream, text: string): void {
  stream.write(stream.isTTY ? displayAlone(text) : text);
}
