import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { VERBS } from '../src/art/motion';
import { busyVerb } from '../web/src/busy';
import { BusyLine } from '../web/src/views/BusyLine';

describe('the busy line', () => {
  it('picks a verb by turn, wrapping round and tolerating negatives', () => {
    expect(busyVerb(0)).toBe(VERBS[0]);
    expect(busyVerb(VERBS.length + 1)).toBe(VERBS[1]);
    expect(busyVerb(-1)).toBe(VERBS[VERBS.length - 1]);
  });

  it('is a status with a spinner and "Working", and no inline style of its own', () => {
    const out = renderToStaticMarkup(createElement(BusyLine, { turn: 0 }));
    expect(out).toMatch(/^<p class="busy-line" role="status">/);
    expect(out).toContain('astryx-spinner');
    expect(out).toContain('Working');
    const styled = out.match(/<[^>]*\sstyle=[^>]*>/g) ?? [];
    for (const tag of styled) expect(tag, tag).toContain('astryx-spinner');
  });

  it('says which turn it is working on', () => {
    expect(renderToStaticMarkup(createElement(BusyLine, { turn: 3 }))).toContain('turn 3');
    expect(renderToStaticMarkup(createElement(BusyLine, { turn: 0 }))).not.toContain('turn');
  });
});
