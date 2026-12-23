import { describe, expect, it } from 'vitest';
import { inPage } from './terminal-harness';

/*
 * The context menu's rows in a real page, with quail's own stylesheets: opening a row turns its chevron, whose corners
 * reach past the rows' edge halfway round.
 */

const ENTRY = {
  stdin: {
    contents: `
      import { createElement } from 'react';
      import { createRoot } from 'react-dom/client';
      import './web/src/astryx.css';
      import './web/src/app.css';
      import { ContextDetails } from './web/src/views/ContextMenu';
      const parts = (n) => Array.from({ length: n }, (_, i) => ({ name: 'part ' + i, tokens: 100 }));
      const breakdown = {
        used: 21000, measured: true, budget: 123000, compactAt: 95000, free: 74000, buffer: 28000, images: 0,
        categories: [
          { id: 'system', name: 'System prompt', tokens: 6000, parts: parts(3) },
          { id: 'messages', name: 'Messages', tokens: 15000, parts: parts(30) },
        ],
        largest: [],
      };
      export const start = (at) => createRoot(at).render(createElement(ContextDetails, { breakdown }));`,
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
