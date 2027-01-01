import { build } from 'esbuild';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { pagePalette } from '../src/art/pagethemes';
import { FJORD } from '../src/art/palette';
import { drawFlowchart } from '../web/src/flowchart/draw';
import { FLOWCHART_MODULE, flowchartImage, flowchartKept } from '../web/src/flowchart/load';
import { codeBlockText } from '../web/src/views/CodeBlock';
import { inView } from './page-view';

/*
 * Flowcharts in an answer: Mermaid's drawing itself, which needs no browser, and the block that shows it, in a real
 * layout engine with the real drawing module in place of the file the page would fetch.
 */

const CHART = 'flowchart TD\n  A[Ask] -->|Yes| B{Done?}';

describe('drawFlowchart', () => {
  it("draws the chart's words in the page's colours for each theme", async () => {
    for (const theme of ['light', 'dark'] as const) {
      const { svg, width, height } = await drawFlowchart(CHART, theme);
      for (const word of ['Ask', 'Yes', 'Done?']) expect(svg).toContain(`>${word}<`);
      expect(svg).toContain(FJORD[theme].ink);
      // A label's colour is written out: worked out from its background, it takes CSS an older Safari can't read.
      expect(svg).not.toContain('color(from');
      expect(svg).not.toContain(FJORD[theme === 'light' ? 'dark' : 'light'].ink);
      expect(width).toBeGreaterThan(50);
      expect(height).toBeGreaterThan(width);
    }
  });

  it('draws in the theme chosen, and never answers one theme with a drawing kept for another', async () => {
    const nord = pagePalette('dark', 'nord').roles;
    const { svg } = await drawFlowchart(CHART, 'dark', 'nord');
    expect(svg).toContain(nord.ink);
    expect(svg).not.toContain(FJORD.dark.ink);
    vi.doMock(FLOWCHART_MODULE, () => ({ drawFlowchart }));
    try {
      await flowchartImage(CHART, 'dark');
      expect(flowchartKept(CHART, 'dark')).toBeDefined();
      expect(flowchartKept(CHART, 'dark', 'fjord')).toBeDefined();
      expect(flowchartKept(CHART, 'dark', 'nord')).toBeUndefined();
    } finally {
      vi.doUnmock(FLOWCHART_MODULE);
    }
  });

  it("keeps the page's colours when a chart asks for a theme of its own", async () => {
    const plain = await drawFlowchart(CHART, 'dark');
    const directive = `%%{init: {"theme": "forest", "themeVariables": {"lineColor": "#ff0000"}}}%%\n${CHART}`;
    const themed = await drawFlowchart(directive, 'dark');
    expect(themed.svg).toContain(FJORD.dark.ink);
    expect(themed.svg).not.toContain('#ff0000');
    expect(themed.width).toBe(plain.width);
  });

  it('refuses a mistake, an empty chart, and one with a picture an image would not load', async () => {
    const picture = 'flowchart TD\n  A@{ img: "https://x.test/a.png", label: "Ask" } --> B';
    await expect(drawFlowchart(picture, 'light')).rejects.toThrow('picture');
    await expect(drawFlowchart('flowchart TD\n  A[Ask', 'light')).rejects.toThrow();
    await expect(drawFlowchart('flowchart TD', 'light')).rejects.toThrow('empty');
  });
});

describe.runIf(process.platform === 'darwin')('a flowchart in an answer', { timeout: 60_000 }, () => {
  /** The page's body, where FLOWCHART_MODULE is `module`. */
  const serving = (module: string, retried = module) => {
    const url = (code: string) => `data:text/javascript,${encodeURIComponent(code)}`;
    const map = { imports: { [FLOWCHART_MODULE]: url(module), [`${FLOWCHART_MODULE}?retry=1`]: url(retried) } };
    return `<script type="importmap">${JSON.stringify(map)}</script>`;
  };
  let real = '';
  /** The page's body where the module fails to load the first time it is asked for. */
  let recovering = '';
  beforeAll(async () => {
    const built = await build({
      entryPoints: ['web/src/flowchart/draw.ts'],
      bundle: true,
      format: 'esm',
      minify: true,
      write: false,
    });
    real = serving(built.outputFiles[0].text);
    recovering = serving('throw new Error("offline")', built.outputFiles[0].text);
  });

  const HELPERS = `
    const fence = (chart) => '\`\`\`mermaid\\n' + chart + '\\n\`\`\`';
    const CHART = ${JSON.stringify(CHART)};
    const drawnSoon = async (box) => {
      for (let i = 0; i < 25 && !box.querySelector('img'); i++) await wait();
      await box.querySelector('img')?.decode();
      return box;
    };
    const draw = (text, more = {}) => drawnSoon(T.draw('Markdown', { text, ...more }));
    const named = (box, name) => box.querySelector('[aria-label="' + name + '"]');
    const look = (box) => ({
      image: !!box.querySelector('img'),
      code: box.querySelector('.code-text').getClientRects().length > 0,
      buttons: [...box.querySelectorAll('.code-tools button')].map((b) => b.getAttribute('aria-label')),
    });
  `;

  it('shows as an image, with its code hidden and still in the text', async () => {
    const got = await inView(
      `${HELPERS}
      const box = await draw(fence(CHART));
      const img = box.querySelector('img');
      return {
        ...look(box),
        src: img.src.slice(0, 19),
        alt: img.alt,
        natural: img.naturalWidth > 50,
        size: [img.getBoundingClientRect().width, img.getBoundingClientRect().height],
        given: [img.width, img.height],
        shapes: box.querySelectorAll('.flowchart svg').length,
        text: box.textContent,
      };`,
      undefined,
      real,
    );
    expect(got).toMatchObject({ image: true, code: false, buttons: ['Show source', 'Copy code'] });
    expect(got).toMatchObject({ src: 'data:image/svg+xml;', alt: 'Flowchart', natural: true, shapes: 0 });
    expect(got.size).toEqual(got.given);
    expect(got.text).toBe(codeBlockText(CHART, 'mermaid'));
  });

  it('turns to its source and back, keeps the focus on the button, and copies the source either way', async () => {
    const got = await inView(
      `${HELPERS}
      const copied = [];
      Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (text) => copied.push(text) } });
      const box = await draw(fence(CHART));
      named(box, 'Copy code').click();
      named(box, 'Show source').focus();
      named(box, 'Show source').click();
      const source = look(box);
      const focused = document.activeElement.getAttribute('aria-label');
      (named(box, 'Copy code') ?? named(box, 'Copied')).click();
      named(box, 'Show drawing').click();
      return { source, focused, back: look(box).image, copied };`,
      undefined,
      real,
    );
    expect(got.source).toMatchObject({ image: false, code: true });
    expect(got.source.buttons).toContain('Show drawing');
    expect(got).toMatchObject({ focused: 'Show drawing', back: true, copied: [CHART, CHART] });
  });

  it('shows the code, with nothing to press but Copy, for what it does not draw', async () => {
    const got = await inView(
      `${HELPERS}
      const cases = {
        open: { text: '\`\`\`mermaid\\n' + CHART, cuts: [] },
        mistake: { text: fence('flowchart TD\\n  A[Ask') },
        empty: { text: fence('flowchart TD') },
        other: { text: fence('sequenceDiagram\\n  A->>B: hi') },
        plan: { text: fence(CHART), plan: true },
      };
      const boxes = Object.entries(cases).map(([name, props]) => [name, T.draw('Markdown', props)]);
      await draw(fence(CHART));
      await wait();
      return Object.fromEntries(boxes.map(([name, box]) => [name, look(box)]));`,
      undefined,
      real,
    );
    for (const name of ['open', 'mistake', 'empty', 'other', 'plan'])
      expect(got[name], name).toEqual({ image: false, code: true, buttons: ['Copy code'] });
  });

  it('shows the code when the drawing module does not load', async () => {
    const got = await inView(
      `${HELPERS}
      const box = T.draw('Markdown', { text: fence(CHART) });
      await wait();
      return look(box);`,
      undefined,
      serving('throw new Error("offline")'),
    );
    expect(got).toEqual({ image: false, code: true, buttons: ['Copy code'] });
  });

  it('draws the next chart after the module once failed to load', async () => {
    const got = await inView(
      `${HELPERS}
      const together = [CHART, CHART + '\\n  B --> C'].map((c) => T.draw('Markdown', { text: fence(c) }));
      await wait();
      const first = together.map((box) => look(box).image);
      return { first, next: look(await draw(fence(CHART + '\\n  B --> D'))).image };`,
      undefined,
      recovering,
    );
    expect(got).toEqual({ first: [false, false], next: true });
  });

  it("draws once the fence closes, and leaves a streaming answer's later words where they were", async () => {
    const got = await inView(
      `${HELPERS}
      const open = '\`\`\`mermaid\\n' + CHART;
      const box = T.draw('Markdown', { text: open, cuts: [] });
      await wait();
      const before = look(box).image;
      const whole = open + '\\n\`\`\`\\n\\nThat is it';
      T.redraw(box, 'Markdown', { text: whole, cuts: [] });
      await drawnSoon(box);
      const at = box.textContent.length;
      T.redraw(box, 'Markdown', { text: whole + ', and more', cuts: [{ at, t: Date.now() }] });
      return { before, after: look(box).image, arrived: [...box.querySelectorAll('.arrive')].map((a) => a.textContent) };`,
      undefined,
      real,
    );
    expect(got).toEqual({ before: false, after: true, arrived: [', and more'] });
  });

  it('is drawn again when the theme changes, without going back to the code between', async () => {
    const got = await inView(
      `${HELPERS}
      T.setTheme('light');
      const box = await draw(fence(CHART));
      const light = box.querySelector('img').src;
      let removed = 0;
      const watch = new MutationObserver((changes) => {
        for (const change of changes) removed += change.removedNodes.length;
      });
      watch.observe(box, { childList: true, subtree: true });
      T.setTheme('dark');
      for (let i = 0; i < 25 && (box.querySelector('img')?.src ?? light) === light; i++) await wait();
      watch.disconnect();
      return { removed, dark: decodeURIComponent(box.querySelector('img').src) };`,
      undefined,
      real,
    );
    expect(got.removed).toBe(0);
    expect(got.dark).toContain(FJORD.dark.ink);
  });

  it('shrinks a little to fit, in its own shape, before it scrolls', async () => {
    const got = await inView(
      `${HELPERS}
      const box = await draw(fence(CHART));
      const img = box.querySelector('img');
      const scroller = box.querySelector('.flowchart');
      const at = async (share) => {
        scroller.style.boxSizing = 'content-box';
        scroller.style.width = img.width0 * share + 'px';
        await wait();
        const { width, height } = img.getBoundingClientRect();
        return { share: width / img.width0, shape: width / height, over: scroller.scrollWidth > scroller.clientWidth };
      };
      img.width0 = Number(img.getAttribute('width'));
      const shape = img.width0 / Number(img.getAttribute('height'));
      return { shape, near: await at(0.9), far: await at(0.4) };`,
      undefined,
      real,
    );
    expect(got.near.share).toBeCloseTo(0.9, 1);
    expect(got.near.over).toBe(false);
    expect(got.far.share).toBeCloseTo(0.75, 2);
    expect(got.far.over).toBe(true);
    for (const { shape } of [got.near, got.far]) expect(shape).toBeCloseTo(got.shape, 1);
  });

  it('scrolls across in its block when it is wider than the page, from its left end', async () => {
    const got = await inView(
      `${HELPERS}
      const nodes = Array.from({ length: 12 }, (_, i) => 'N' + i + '[Step number ' + i + ']').join(' --> ');
      const box = await draw(fence('flowchart LR\\n  ' + nodes));
      const scroller = box.querySelector('.flowchart');
      const left = box.querySelector('img').getBoundingClientRect().left - scroller.getBoundingClientRect().left;
      return { over: scroller.scrollWidth > scroller.clientWidth, left, page: document.documentElement.scrollWidth };`,
      { width: 375, height: 700 },
      real,
    );
    expect(got.over).toBe(true);
    expect(got.left).toBeGreaterThanOrEqual(0);
    expect(got.page).toBe(375);
  });
});
