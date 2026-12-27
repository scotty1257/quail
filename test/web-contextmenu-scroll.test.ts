import { describe, expect, it } from 'vitest';
import { inPage } from './terminal-harness';

/*
 * The context menu in a real page, with quail's own stylesheets: opening a row turns its chevron, whose corners reach
 * past the rows' edge halfway round, and the menu's height is set, so its words must fit in it.
 */

const ENTRY = {
  stdin: {
    contents: `
      import { createElement, useRef } from 'react';
      import { createRoot } from 'react-dom/client';
      import './web/src/astryx.css';
      import './web/src/app.css';
      import { ContextDetails, SessionContextMenu } from './web/src/views/ContextMenu';
      const parts = (n) => Array.from({ length: n }, (_, i) => ({ name: 'part ' + i, tokens: 100 }));
      const breakdown = {
        used: 21000, measured: true, budget: 123000, compactAt: 95000, free: 74000, buffer: 28000, images: 0,
        categories: [
          { id: 'system', name: 'System prompt', tokens: 6000, parts: parts(3) },
          { id: 'messages', name: 'Messages', tokens: 15000, parts: parts(30) },
        ],
        largest: [],
      };
      export const start = (at) => createRoot(at).render(createElement(ContextDetails, { breakdown }));
      // As much as the menu ever says: every category, and both notes.
      const [system, messages] = breakdown.categories;
      const full = {
        ...breakdown,
        images: 2,
        categories: [
          system,
          { id: 'tools', name: 'Tool schemas', tokens: 6000, parts: parts(3) },
          messages,
          { id: 'added', name: 'Added context (time, git, memory)', tokens: 1000, parts: parts(3) },
        ],
      };
      function Menu({ says }) {
        const anchorRef = useRef(null);
        const style = { position: 'fixed', insetBlockEnd: 20, insetInlineEnd: 60 };
        const connection = { request: async () => ({ ...full, ...says }) };
        const nothing = () => {};
        const does = { onClose: nothing, onOpen: nothing, onSummarize: nothing };
        const props = { connection, sessionId: 's', open: true, blocked: false, busy: false, anchorRef, ...does };
        return [
          createElement('button', { key: 'ring', ref: anchorRef, className: 'context-meter', style }),
          createElement(SessionContextMenu, { key: 'menu', ...props }),
        ];
      }
      export const open = (at, says) => createRoot(at).render(createElement(Menu, { says }));`,
    resolveDir: process.cwd(),
    loader: 'tsx' as const,
  },
  external: ['/fonts/*'],
};

describe.runIf(process.platform === 'darwin')("the context menu's rows", () => {
  it('never scroll sideways while a row opens, and still scroll down', async () => {
    const got = await inPage({
      entry: ENTRY,
      body: `<link rel="stylesheet" href="page.css">
        <div id="panel" class="context-panel" style="width:400px;height:400px;box-sizing:border-box"></div>`,
      script: `
        T.start(document.getElementById('panel'));
        await wait();
        const rows = document.querySelector('.context-rows');
        const past = () => rows.scrollWidth - rows.clientWidth;
        const before = past();
        rows.querySelectorAll('button')[1].click();
        await new Promise((r) => setTimeout(r, 0));
        const turns = rows.getAnimations({ subtree: true });
        let widest = 0;
        for (const turn of turns) {
          turn.pause();
          const end = turn.effect.getComputedTiming().endTime;
          for (let i = 0; i <= 10; i++) {
            turn.currentTime = (end * i) / 10;
            widest = Math.max(widest, past());
          }
          turn.finish();
        }
        const after = past();
        const { overflowX } = getComputedStyle(rows);
        return { turns: turns.length, before, widest, after, overflowX, down: rows.scrollHeight > rows.clientHeight };`,
    });
    // The turning chevron does reach past the edge, so the page would show a scrollbar for it if the rows scrolled.
    expect(got).toMatchObject({ before: 0, after: 0, down: true });
    expect(got.turns).toBeGreaterThan(0);
    expect(got.widest).toBeGreaterThan(0);
    expect(got.overflowX).toBe('hidden');
  }, 60_000);
});

describe.runIf(process.platform === 'darwin')('the context menu', () => {
  const [local, hosted, unmeasured] = [{}, { hosted: true }, { hosted: true, measured: false }];
  it.each([
    [375, 'a local model', local],
    [375, 'a hosted one', hosted],
    [375, 'a hosted one not asked yet', unmeasured],
    [800, 'a local model', local],
    [800, 'a hosted one', hosted],
  ])(
    'has room for all it says at %i px without scrolling, on %s',
    async (width, _on, says) => {
      const got = await inPage({
        entry: ENTRY,
        size: { width, height: 780 },
        body: '<link rel="stylesheet" href="page.css"><div id="root"></div>',
        script: `
        T.open(document.getElementById('root'), ${JSON.stringify(says)});
        await wait();
        const part = (name) => document.querySelector(name);
        const past = (el) => [el.scrollWidth - el.clientWidth, el.scrollHeight - el.clientHeight];
        const inside = (el, of) => {
          const [a, b] = [el.getBoundingClientRect(), of.getBoundingClientRect()];
          return a.left >= b.left && a.right <= b.right && a.top >= b.top && a.bottom <= b.bottom;
        };
        const panel = part('.context-panel');
        return {
          past: [panel, part('.context-rows')].map(past),
          words: part('.context-summarize').innerText,
          inside: [part('.context-summarize button'), part('.context-summarize p')].map((el) => inside(el, panel)),
        };`,
      });
      expect(got.words).toContain('Summarize now');
      expect(got).toMatchObject({ past: Array(2).fill([0, 0]), inside: [true, true] });
    },
    60_000,
  );
});
