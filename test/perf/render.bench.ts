// Rendering benchmarks (UI-12), not part of `npm run check`. Run with:
//   npx esbuild test/perf/render.bench.ts --bundle --platform=node --format=esm --packages=external \
//     --outfile=dist/render-bench.mjs && NODE_ENV=production node dist/render-bench.mjs
// SKIP_STREAM=1 leaves out the streaming runs.
import { Box, renderToString } from 'ink';
import { createElement } from 'react';
import { createCompleter } from '../../src/ui/complete';
import { AssistantBlock, UserMessage } from '../../src/ui/components';
import { LiveHighlight, renderMarkdown, splitStable } from '../../src/ui/markdown';
import { itemsToRender, selectRows } from '../../src/ui/viewport';
import { codeLines, filePaths, transcript } from './corpus';

/** Runs `fn` `n` times after a warm-up and prints the median wall time and the CPU time per run. */
function bench(name: string, fn: () => void, n = 20) {
  fn();
  const times: number[] = [];
  const cpu0 = process.cpuUsage();
  for (let i = 0; i < n; i++) {
    const t = performance.now();
    fn();
    times.push(performance.now() - t);
  }
  const cpu = process.cpuUsage(cpu0);
  times.sort((a, b) => a - b);
  const median = times[Math.floor(n / 2)];
  console.log(`${name}: median ${median.toFixed(2)} ms, cpu ${((cpu.user + cpu.system) / 1000 / n).toFixed(2)} ms/run`);
}
const describe = (name: string, body: () => void) => {
  console.log(`\n${name}`);
  body();
};

const COLUMNS = 100;
const ROWS = 40;
const items = transcript(2000);
const el = (it: (typeof items)[number], expanded: boolean) =>
  it.kind === 'user'
    ? createElement(UserMessage, { key: it.id, text: it.text })
    : createElement(AssistantBlock, {
        key: it.id,
        rendered: renderMarkdown(it.text, COLUMNS - 2, { collapse: !expanded }),
        first: true,
      });

describe('fullscreen frame, 2,000-line transcript', () => {
  // After a resize or ctrl+o every item has lost its rows; each remembers its height at the old width.
  const heights = new Map(
    items.map((it) => [it.id, renderToString(el(it, false), { columns: COLUMNS + 20 }).split('\n').length]),
  );
  bench('cold frame (resize or ctrl+o): mount and convert the items in reach', () => {
    const cold = items.map((it) => ({ item: it, estimate: heights.get(it.id) }));
    const sel = selectRows(cold, ROWS + 1);
    renderToString(
      createElement(
        Box,
        { flexDirection: 'column' },
        sel.parts.map((p) => (p.kind === 'item' ? el(p.item, true) : null)),
      ),
      { columns: COLUMNS },
    );
    for (const it of itemsToRender(cold, 2 * ROWS + 1)) renderToString(el(it, true), { columns: COLUMNS }).split('\n');
  });
  const cache = new Map(items.map((it) => [it.id, renderToString(el(it, true), { columns: COLUMNS }).split('\n')]));
  bench('steady frame (spinner tick or keystroke)', () => {
    const sel = selectRows(
      items.map((it) => ({ item: it, rows: cache.get(it.id) })),
      ROWS + 1,
    );
    renderToString(
      createElement(
        Box,
        { flexDirection: 'column' },
        sel.parts.map((p, i) => (p.kind === 'rows' ? createElement('ink-text', { key: i }, p.text) : null)),
      ),
      { columns: COLUMNS },
    );
  });
});

describe('completion keystroke, 5,000 files', () => {
  const paths = filePaths(5000);
  const typed = '@file_12_gam';
  // Each keystroke calls the completer about three times: the Input's render, its key handler, the re-render.
  // Divide by the 12 keystrokes for the time per keystroke.
  bench('type @file_12_gam (12 keystrokes, 3 calls each)', () => {
    const complete = createCompleter();
    for (let k = 1; k <= typed.length; k++) {
      const v = `see ${typed.slice(0, k)}`;
      for (let r = 0; r < 3; r++) complete(v, v.length, [], paths);
    }
  });
});

describe('streaming a 1,000-line code block', () => {
  if (process.env.SKIP_STREAM) return;
  const text = ['Here is the file:', '', '```ts', ...codeLines(1000), '```', ''].join('\n');
  const chunks: string[] = [];
  for (let i = 0; i < text.length; i += 16) chunks.push(text.slice(i, i + 16));
  const stream = (expanded: boolean) => {
    let buf = '';
    const live = new LiveHighlight();
    for (const c of chunks) {
      buf += c;
      const [stable, rest] = splitStable(buf);
      if (stable) buf = rest;
      renderMarkdown(buf, COLUMNS - 2, { collapse: !expanded, tail: true, live });
    }
  };
  bench('folded (default)', () => stream(false), 3);
  bench('expanded (ctrl+o)', () => stream(true), 2);
});
