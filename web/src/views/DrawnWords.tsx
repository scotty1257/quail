import type { ReactNode } from 'react';

/**
 * Words the stylesheet draws, for a control inside an answer, named by its aria-label. They are no text of the page's,
 * as a code block's line numbers are not: a streaming answer's cuts are measured on its text (codeBlockText), and a
 * selection, a quote and Find hold the answer's words alone.
 */
export function DrawnWords({ words }: { words: string }): ReactNode {
  return <span className="drawn-words" data-words={words} />;
}
