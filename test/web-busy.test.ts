import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { SPINNER, VERB_MS, VERBS, verbAt } from '../src/art/motion';
import { BUSY_HOLD_MS } from '../web/src/phase';
import { BusyLine, Held } from '../web/src/views/BusyLine';

describe('the busy line', () => {
  it('has plenty of bird words, none twice', () => {
    expect(VERBS.length).toBeGreaterThanOrEqual(30);
    expect(new Set(VERBS).size).toBe(VERBS.length);
  });

  it('moves on to the next word every few seconds, wrapping round and tolerating negatives', () => {
    expect(VERB_MS).toBeGreaterThanOrEqual(3000);
    expect(VERB_MS).toBeLessThanOrEqual(6000);
    expect(verbAt(0, 0)).toBe(VERBS[0]);
    expect(verbAt(0, VERB_MS - 1)).toBe(VERBS[0]);
    expect(verbAt(0, VERB_MS)).toBe(VERBS[1]);
    expect(verbAt(5, 2 * VERB_MS)).toBe(VERBS[7]);
    expect(verbAt(VERBS.length, 0)).toBe(VERBS[0]);
    expect(verbAt(-1, 0)).toBe(VERBS[VERBS.length - 1]);
  });

  it('shows the busy egg and an ink shimmer, with no braille or twilight', () => {
    const out = renderToStaticMarkup(createElement(BusyLine, { seed: 0 }));
    expect(out).toMatch(/^<p class="busy-line" role="status">/);
    expect(out).toContain('egg-busy');
    expect(out).toContain('class="shimmer"');
    expect(out).not.toMatch(/\btw-/);
    for (const glyph of SPINNER) expect(out).not.toContain(glyph);
    expect(out).not.toContain('flow-spinner');
    expect(out).not.toContain('astryx-spinner');
    expect(out).not.toContain('Working');
    expect(out).not.toMatch(/\sstyle=/);
  });

  it('is said once: the plain words for a screen reader, every letter and the egg hidden', () => {
    const out = renderToStaticMarkup(createElement(BusyLine, { seed: 3 }));
    const word = `${VERBS[3]}…`;
    expect(out.split(`<span class="sr-only">${word}</span>`)).toHaveLength(2);
    // Outside the screen-reader copy, nothing a reader hears: the letters and the egg sit in aria-hidden spans.
    const heard = out
      .replace(`<span class="sr-only">${word}</span>`, '')
      .replace(/<canvas[^>]*><\/canvas>/g, '')
      .replace(/<span aria-hidden="true"[^>]*>(?:<span[^>]*>.<\/span>|[^<])*<\/span>/g, '')
      .replace(/<[^>]+>/g, '')
      .trim();
    expect(heard).toBe('');
  });
});

describe('a held busy line', () => {
  it('draws nothing at first: it appears only if the turn outlasts the hold', () => {
    const out = renderToStaticMarkup(createElement(Held, { ms: BUSY_HOLD_MS }, createElement('p', null, 'Foraging…')));
    expect(out).toBe('');
  });
});
