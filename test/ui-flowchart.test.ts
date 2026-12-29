import { stripVTControlCharacters as plain } from 'node:util';
import stringWidth from 'string-width';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '../src/agent/session';

vi.stubEnv('FORCE_COLOR', '1');

const CHART = 'flowchart TD\n  A[Ask] -->|yes| B[Answer]';
const WIDE =
  'flowchart LR\n  A[A first long label] --> B[A second long label] --> C[A third long label] --> D[A fourth long label]';
const fenced = (chart: string, label = 'mermaid') => `\`\`\`${label}\n${chart}\n\`\`\``;

// Each test starts with Mermaid not loaded, as quail does.
let md: typeof import('../src/ui/markdown');
let charts: typeof import('../src/ui/flowchart');
beforeEach(async () => {
  vi.resetModules();
  md = await import('../src/ui/markdown');
  charts = await import('../src/ui/flowchart');
});

const rowsOf = (drawn: string) => drawn.split('\n').map(plain);
const draw = (markdown: string, width = 60, o = {}) => rowsOf(md.renderMarkdown(markdown, width, o));
/** What the same block draws under a label that is never a chart: the code block as it is. */
const asCode = (markdown: string, width = 60) =>
  draw(markdown.replace('mermaid', 'mermaix'), width).map((r) => r.replace('mermaix', 'mermaid'));

describe('a flowchart in the terminal', () => {
  it('is drawn in the panel a code block uses, every row as wide as it', async () => {
    await charts.loadFlowcharts();
    const rows = draw(fenced(CHART));
    expect(rows[0].trim()).toBe('flowchart');
    const text = rows.join('\n');
    for (const part of ['┌', '▼', 'Ask', 'yes', 'Answer']) expect(text).toContain(part);
    expect(text).not.toContain('-->');
    for (const row of rows) expect(stringWidth(row)).toBe(60);
  });

  it('shows as source, saying why, when it is wider than the panel', async () => {
    await charts.loadFlowcharts();
    const { columns } = charts.drawFlowchart(WIDE) ?? { columns: 0 };
    expect(columns).toBeGreaterThan(80);
    const rows = draw(fenced(WIDE), 80);
    expect(rows[0].trim()).toBe(`mermaid · 2 lines · too wide to draw here (${columns} columns)`);
    expect(rows.join('\n')).toContain('A[A first long label] -->');
    expect(draw(fenced(WIDE), columns + 2)[0].trim()).toBe('flowchart');
    for (const row of draw(fenced(WIDE), 40)) expect(stringWidth(row)).toBe(40);
  });

  it('is never folded, though a source in its place is', async () => {
    await charts.loadFlowcharts();
    const long = `flowchart TD\n${Array.from({ length: 14 }, (_, i) => `  N${i} --> N${i + 1}`).join('\n')}`;
    const drawn = draw(fenced(long), 60, { collapse: true }).join('\n');
    expect(drawn).toContain('N14');
    expect(drawn).not.toContain('ctrl+o');
    const wide = `flowchart LR\n${Array.from({ length: 14 }, (_, i) => `  N${i} --> N${i + 1}`).join('\n')}`;
    const rows = draw(fenced(wide), 100, { collapse: true });
    expect(rows[0]).toContain('ctrl+o to expand');
    expect(rows[0]).toContain('too wide to draw here');
  });

  it('shows whatever it cannot draw as the code block it is today', async () => {
    const one = fenced(CHART);
    expect(charts.flowchartsLoaded()).toBe(false);
    expect(draw(one)).toEqual(asCode(one));
    await charts.loadFlowcharts();
    const others = [
      one.slice(0, -4),
      fenced('sequenceDiagram\n  A->>B: hi'),
      fenced('flowchart TD\n  A[unclosed --> B'),
      fenced('flowchart TD'),
    ];
    for (const block of others) expect(draw(block), block).toEqual(asCode(block));
  });

  it('stays source in a plan to approve, with the comments a drawing leaves out', async () => {
    await charts.loadFlowcharts();
    const rows = draw(fenced(`${CHART}\n  %% then delete the branch`), 60, { plan: true });
    expect(rows[0]).toContain('mermaid');
    expect(rows.join('\n')).toContain('%% then delete the branch');
    expect(rows.join('\n')).not.toContain('▼');
  });

  it('loads as its fence streams in, so the finished block is drawn', async () => {
    const live = new md.LiveHighlight();
    md.renderMarkdown('Words, and `mermaid`.', 60, { live });
    expect(charts.flowchartsLoading()).toBe(false);
    md.renderMarkdown('```mermaid\nflowchart TD', 60, { live });
    expect(charts.flowchartsLoading()).toBe(true);
    md.renderMarkdown(fenced(CHART), 60, { live });
    await charts.loadFlowcharts();
    // The same text again: the block kept from before the load is not used.
    expect(plain(md.renderMarkdown(fenced(CHART), 60, { live }))).toContain('▼');
  });

  it('stays source, at once, with more arrows than it would be quick to draw', async () => {
    await charts.loadFlowcharts();
    const side = (name: string) => Array.from({ length: 40 }, (_, i) => `${name}${i}`).join(' & ');
    for (const above of ['', '%%{init: {"maxEdges": 9999}}%%\n']) {
      const began = performance.now();
      expect(charts.drawFlowchart(`${above}flowchart TD\n  ${side('A')} --> ${side('B')}`)).toBeUndefined();
      expect(performance.now() - began).toBeLessThan(1000);
    }
  });

  it('stays source with a line break written as an entity, which would leave its box crooked', async () => {
    await charts.loadFlowcharts();
    for (const entity of ['&#10;', '#10;', '&#x0a;', '&#13;', '&NewLine;'])
      expect(charts.drawFlowchart(`flowchart TD\n  A["one${entity}two"] --> B`), entity).toBeUndefined();
    expect(charts.drawFlowchart('flowchart TD\n  A["one<br>two &#100;"] --> B')).toBeDefined();
  });

  it('lets no escape in a label reach the terminal, raw or as an entity', async () => {
    await charts.loadFlowcharts();
    const links = ['\x1b]8;;https://x.test\x07go\x1b]8;;\x07', '\x1b[2Jgone', '\x1b[31mred'];
    const entities = ['&#27;[2J', '&#x1b;[31mred', '#27;[31mred', '&#8238;turned'];
    for (const label of [...links, ...entities]) {
      const drawn = md.renderMarkdown(fenced(`flowchart TD\n  A["${label}"] --> B`), 60);
      // quail's own colours are taken out; the label's red is none of them.
      const left = drawn.replace(/\x1b\[(?!31m)[\d;]+m/g, '');
      expect(left, JSON.stringify(label)).not.toMatch(/[\x00-\x09\x0b-\x1f\x7f-\x9f\u202a-\u202e]/);
    }
  });
});

// The first import of all the slash commands takes seconds while the full suite loads every core.
describe('a conversation opened again', () => {
  it('is not held back by a load that is over, or by an answer with no chart', async () => {
    expect(charts.flowchartsReady('words')).toBe(true);
    expect(charts.flowchartsLoading()).toBe(false);
    expect(charts.flowchartsReady(fenced(CHART))).toBe(false);
    await charts.loadFlowcharts();
    expect(charts.flowchartsReady(fenced(CHART))).toBe(true);
  });

  it('loads Mermaid only for one with a chart in it', async () => {
    await charts.loadFlowchartsFor(['words', '```ts\nconst mermaid = 1\n```']);
    expect(charts.flowchartsLoading()).toBe(false);
    await charts.loadFlowchartsFor(['words', `Here:\n\n${fenced(CHART)}`]);
    expect(charts.flowchartsLoaded()).toBe(true);
  });

  it('is replayed once its charts can be drawn', { timeout: 30_000 }, async () => {
    const { redrawTranscript } = await import('../src/ui/slash');
    const messages = [{ role: 'assistant', content: fenced(CHART) }];
    const session = { conversation: { view: { messages } } } as unknown as Session;
    let ready = false;
    const replay = () => {
      ready = charts.flowchartsLoaded();
    };
    await redrawTranscript({ clearScreen: () => {}, reset: () => {}, replay }, session);
    expect(ready).toBe(true);
  });
});
