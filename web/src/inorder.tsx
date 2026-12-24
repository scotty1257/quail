import { Fragment, type ReactNode } from 'react';
import { callLabel, showsWhole } from '../../src/interaction/calllabel';
import type { LinePart } from './cards';

/*
 * A command, a path or a line of a file in the order it is written. The browser turns neighbouring words in a
 * right-to-left script round as one phrase, spaces, quotes and slashes between them too, so `cp A B` in Hebrew would
 * show B before A. Each run of such letters is set apart from the rest instead: it reads right to left inside, and the
 * runs stand where the command has them. Nothing is added to the text, so it is copied as it was asked. Prose is left
 * to the browser's own rules.
 */

/**
 * A run of the letters, marks and digits of the right-to-left scripts: the blocks Unicode gives them. A joiner between
 * two of them is part of a word (Persian), which only the content of a change still holds as a character.
 */
const RUN = String.raw`[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFE\u{10800}-\u{10FFF}\u{1E800}-\u{1EFFF}]+`;
const RIGHT_TO_LEFT = new RegExp(String.raw`(${RUN}(?:[\u200C\u200D]${RUN})*)`, 'u');

/** `text` with each of its right-to-left runs apart. Text without one is drawn as it is. */
export function InOrder({ text }: { text: string }): ReactNode {
  const pieces = text.split(RIGHT_TO_LEFT);
  if (pieces.length === 1) return text;
  return (
    <bdi dir="ltr">
      {/* Split at a group, every second piece is a run. By place: the pieces are the text, in its order. */}
      {pieces.map((piece, i) => (i % 2 ? <bdi key={i}>{piece}</bdi> : piece))}
    </bdi>
  );
}

/** The parts of a line from offset `from` to `to`, those that match a search as marks. */
function marked(parts: LinePart[], from: number, to: number): ReactNode[] {
  let end = 0;
  return parts.map(({ text, hit }, i) => {
    const start = end;
    end += text.length;
    const shown = text.slice(Math.max(0, from - start), Math.max(0, to - start));
    if (!shown) return null;
    return hit ? <mark key={i}>{shown}</mark> : <Fragment key={i}>{shown}</Fragment>;
  });
}

/** The same for a line with marks in it. A run is one piece whatever is marked in it, or its letters would change places. */
export function MarkedInOrder({ parts }: { parts: LinePart[] }): ReactNode {
  const pieces = parts
    .map((part) => part.text)
    .join('')
    .split(RIGHT_TO_LEFT);
  let end = 0;
  const shown = pieces.map((piece, i) => {
    const start = end;
    end += piece.length;
    const words = marked(parts, start, end);
    return i % 2 ? <bdi key={i}>{words}</bdi> : <Fragment key={i}>{words}</Fragment>;
  });
  return pieces.length === 1 ? shown : <bdi dir="ltr">{shown}</bdi>;
}

/** The same for a tooltip, which holds a string: each run between the characters that set it apart. */
export const tooltipInOrder = (text: string): string =>
  text
    .split(RIGHT_TO_LEFT)
    .map((piece, i) => (i % 2 ? `\u2068${piece}\u2069` : piece))
    .join('');

/** A call's label (callLabel): what ran or was changed in its own order, and the words of any other call as they read. */
export function CallLabel({ tool, label }: { tool: string; label: string }): ReactNode {
  const shown = callLabel(tool, label);
  return showsWhole(tool) ? <InOrder text={shown} /> : shown;
}
