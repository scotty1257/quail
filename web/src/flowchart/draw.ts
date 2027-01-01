import { flowchart } from '@mermaid-js/diagram-flowchart';
import { createMermaid } from '@mermaid-js/mermaid-base';
import { pagePalette, type ThemeName } from '../../../src/art/pagethemes';
import type { Theme } from '../theme';

/*
 * Draws a Mermaid flowchart as SVG. An esbuild entry of its own (/flowchart.js, scripts/web-build.mjs) that load.ts
 * imports by path the first time an answer holds a chart: app.js carries none of Mermaid (about 250 KB compressed).
 */

/** A chart as SVG text, and its size in CSS pixels. */
export interface FlowchartSvg {
  svg: string;
  width: number;
  height: number;
}

/**
 * The theme the page is drawn in (`name`, or Fjord) as Mermaid's. The drawing is shown as an image, which can't read
 * the stylesheet's tokens, so these are the same values from src/art/pagethemes.ts. It stands on the code colour, as
 * the block around it.
 */
function themeVariables(theme: Theme, name?: ThemeName): Record<string, string> {
  const c = pagePalette(theme, name).roles;
  return {
    background: c.code,
    mainBkg: c.surface,
    nodeBorder: c.muted,
    nodeTextColor: c.ink,
    lineColor: c.muted,
    textColor: c.ink,
    titleColor: c.ink,
    edgeLabelBackground: c.code,
    flowchartEdgeLabelColor: c.ink,
    clusterBkg: c.page,
    clusterBorder: c.line,
  };
}

/** A Mermaid of its own for each theme, since the colours are set on the instance, not on a drawing. */
const drawers = new Map<string, Promise<ReturnType<typeof createMermaid>>>();

async function makeDrawer(theme: Theme, name?: ThemeName) {
  const mermaid = createMermaid();
  await mermaid.registerPlugins([flowchart]);
  // `secure` keeps a chart's own `%%{init}%%` from picking a theme: it would be drawn for a white page.
  mermaid.initialize({
    theme: 'base',
    themeVariables: themeVariables(theme, name),
    secure: ['theme', 'themeVariables', 'darkMode'],
  });
  return mermaid;
}

function drawerFor(theme: Theme, name?: ThemeName) {
  const key = `${theme} ${name ?? 'fjord'}`;
  const drawer = drawers.get(key) ?? makeDrawer(theme, name);
  drawers.set(key, drawer);
  return drawer;
}

/** Anything drawn at all: a chart with no nodes yet (`flowchart TD` alone) comes out as an empty picture. */
const SHAPE = /<(?:rect|path|circle|ellipse|polygon|text)\b/;

/**
 * Draws `source` in the page's colours for `theme`. Rejects when Mermaid can't read the chart, when it is empty, and
 * when a node is a picture: an SVG shown as an image loads nothing, so the picture would be missing without a word.
 */
export async function drawFlowchart(source: string, theme: Theme, name?: ThemeName): Promise<FlowchartSvg> {
  const { svg, width, height } = await (await drawerFor(theme, name)).render('flowchart', source);
  if (!SHAPE.test(svg)) throw new Error('The flowchart is empty.');
  if (/<image\b/.test(svg)) throw new Error('The flowchart has a picture in it.');
  return { svg, width, height };
}
