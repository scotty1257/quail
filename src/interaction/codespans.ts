/** A piece of a line: plain words, or what stood between backticks. */
export interface Span {
  text: string;
  code: boolean;
}

/**
 * A one-line text cut at its `code`, for a row that draws words but not whole Markdown (a plan's step). A backtick with
 * no partner stays as it was written.
 */
export function codeSpans(text: string): Span[] {
  return text
    .split(/(`[^`]+`)/)
    .filter((piece) => piece !== '')
    .map((piece) =>
      piece.length > 2 && piece.startsWith('`') && piece.endsWith('`')
        ? { text: piece.slice(1, -1), code: true }
        : { text: piece, code: false },
    );
}
