import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { flowT, SPINNER, VERBS } from '../src/art/motion';
import { busyVerb } from '../web/src/busy';
import { bandIndex } from '../web/src/pixel/bands';
import { BusyLine } from '../web/src/views/BusyLine';

describe('the busy line', () => {
  it("picks the terminal's verb by turn, wrapping round and tolerating negatives", () => {
    expect(busyVerb(0)).toBe(VERBS[0]);
    expect(busyVerb(1)).toBe(VERBS[1]);
    expect(busyVerb(VERBS.length)).toBe(VERBS[0]);
    expect(busyVerb(VERBS.length + 1)).toBe(VERBS[1]);
    expect(busyVerb(-1)).toBe(VERBS[VERBS.length - 1]);
  });

  it('is a status: the braille spinner and the verb, both flowing through the twilight bands', () => {
    const out = renderToStaticMarkup(createElement(BusyLine, { turn: 0 }));
    expect(out).toMatch(/^<p class="busy-line" role="status">/);
    // The page renders frame 0 on the server, so the bands are frame 0's.
    expect(out).toContain(
      `<span aria-hidden="true" class="flow-spinner tw-${bandIndex(flowT(0, 1, 0))}">${SPINNER[0]}</span>`,
    );
    const word = `${VERBS[0]}…`;
    const letters = [...out.matchAll(/<span class="(tw-\d)">(.)<\/span>/g)].map((m) => [m[2], m[1]]);
    expect(letters).toEqual(Array.from(word, (ch, i) => [ch, `tw-${bandIndex(flowT(i, word.length, 0))}`]));
    expect(out).not.toContain('astryx-spinner');
    expect(out).not.toContain('Working');
    expect(out).not.toMatch(/\sstyle=/);
  });

  it('is said once: the plain words for a screen reader, every letter and the spinner hidden', () => {
    const out = renderToStaticMarkup(createElement(BusyLine, { turn: 3 }));
    const word = `${VERBS[3]}…`;
    expect(out.split(`<span class="sr-only">${word}</span>`)).toHaveLength(2);
    // Outside the screen-reader copy, nothing a reader hears: the letters and the spinner sit in aria-hidden spans.
    const heard = out
      .replace(`<span class="sr-only">${word}</span>`, '')
      .replace(/<span aria-hidden="true"[^>]*>(?:<span[^>]*>.<\/span>|[^<])*<\/span>/g, '')
      .replace(/<[^>]+>/g, '')
      .trim();
    expect(heard).toBe('');
  });
});
