import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { type Client, StartWatch } from '../web/src/starting';
import { HomeBird } from '../web/src/views/HomeBird';
import { CornerQuail, HomeStartBubble, PerchedQuail, StartQuailProvider } from '../web/src/views/StartQuail';

const nothing = () => {};

/** A watch whose quail was there and went away, with the first second over; `failed` when the app gave up on it. */
async function gone(failed: boolean): Promise<StartWatch> {
  const watch = new StartWatch({
    failed: async () => failed,
    schedule: (_ms, fn) => {
      fn();
      return nothing;
    },
  });
  watch.heard('ready');
  watch.heard('offline');
  await new Promise((resolve) => setTimeout(resolve));
  return watch;
}

function draw(watch: StartWatch, client: Client, children: ReactNode): string {
  const value = {
    watch,
    client,
    tryNow: nothing,
    ...(client === 'desktop' ? { startAgain: async () => {}, showLog: nothing } : {}),
  };
  return renderToStaticMarkup(createElement(StartQuailProvider, { value }, children));
}

describe('the quail that says quail is away', () => {
  it('draws nothing while quail is there', () => {
    const watch = new StartWatch();
    for (const view of [PerchedQuail, CornerQuail, HomeStartBubble])
      expect(draw(watch, 'desktop', createElement(view))).toBe('');
  });

  it('pecks on the message box while the app restarts quail, with nothing to press', async () => {
    const html = draw(await gone(false), 'desktop', createElement(PerchedQuail));
    expect(html).toContain('bird-pecking');
    expect(html).toContain('Quail stopped. Starting it again…');
    expect(html).toContain('You can keep typing.');
    expect(html).not.toContain('<button');
  });

  it('offers the log and a new start once the app gave up', async () => {
    const watch = await gone(true);
    for (const view of [PerchedQuail, CornerQuail, HomeStartBubble]) {
      const html = draw(watch, 'desktop', createElement(view));
      expect(html).toContain('Show log');
      expect(html).toContain('Start again');
      expect(html).not.toContain('bird-pecking');
    }
  });

  it('offers a try at once in a browser, and speaks of a message box only on one', async () => {
    const watch = await gone(false);
    const corner = draw(watch, 'browser', createElement(CornerQuail));
    expect(corner).toContain('Try now');
    expect(corner).not.toContain('You can keep typing.');
  });

  it('leaves the corner empty while a page shows quail itself', async () => {
    const watch = await gone(false);
    watch.place();
    expect(draw(watch, 'browser', createElement(CornerQuail))).toBe('');
  });
});

describe("home's bird while quail starts", () => {
  it('sleeps, hidden from a screen reader, which hears the greeting', () => {
    const html = renderToStaticMarkup(createElement(HomeBird, { asleep: true }));
    expect(html).toContain('snore');
    expect(html).toContain('aria-hidden="true"');
    expect(html).not.toContain('<button');
  });
});
