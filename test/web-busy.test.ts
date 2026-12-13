import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { BusyLine } from '../web/src/views/BusyLine';

describe('the busy line', () => {
  it('is a status with a spinner and "Working", and no inline style of its own', () => {
    const out = renderToStaticMarkup(createElement(BusyLine, { turn: 0 }));
    expect(out).toMatch(/^<p class="busy-line" role="status">/);
    expect(out).toContain('astryx-spinner');
    expect(out).toContain('Working');
    const styled = out.match(/<[^>]*\sstyle=[^>]*>/g) ?? [];
    for (const tag of styled) expect(tag, tag).toContain('astryx-spinner');
  });

  it('is announced once: the spinner is hidden from assistive tech beside the visible word', () => {
    const out = renderToStaticMarkup(createElement(BusyLine, { turn: 0 }));
    expect(out).not.toContain('aria-label="Working"');
    expect(out).toMatch(/<[^>]*astryx-spinner[^>]*aria-hidden="true"|<[^>]*aria-hidden="true"[^>]*astryx-spinner/);
  });

  it('says which turn it is working on', () => {
    expect(renderToStaticMarkup(createElement(BusyLine, { turn: 3 }))).toContain('turn 3');
    expect(renderToStaticMarkup(createElement(BusyLine, { turn: 0 }))).not.toContain('turn');
  });
});
