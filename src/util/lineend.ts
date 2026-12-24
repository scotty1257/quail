export type LineEnd = '\n' | '\r\n';

/**
 * The line ending a file uses: the one most of its lines have, LF for a tie. Text quail adds to a CRLF file must be
 * CRLF too, or the file ends up mixed; and one stray CRLF must not turn an LF file's new lines into CRLF (#320).
 */
export function lineEnd(text: string): LineEnd {
  const all = text.split('\n').length - 1;
  const crlf = text.split('\r\n').length - 1;
  return crlf > all - crlf ? '\r\n' : '\n';
}
