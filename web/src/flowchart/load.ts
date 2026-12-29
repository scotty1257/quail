import type { Theme } from '../theme';

/** Where the drawing code is served: its own esbuild entry (scripts/web-build.mjs), so app.js carries no Mermaid. */
export const FLOWCHART_MODULE = '/flowchart.js';

/** A drawn chart as an <img> takes it. */
export interface FlowchartImage {
  /** A data: URL, which the page's `img-src` allows. As an image an SVG runs no script and loads nothing. */
  src: string;
  width: number;
  height: number;
}

/** How many drawings are kept: a conversation scrolled through or drawn again shows its charts at once. */
const KEPT = 50;

const drawings = new Map<string, FlowchartImage>();
const keyOf = (source: string, theme: Theme) => `${theme}\n${source}`;

function keep(key: string, image: FlowchartImage): FlowchartImage {
  drawings.set(key, image);
  if (drawings.size > KEPT) drawings.delete(drawings.keys().next().value as string);
  return image;
}

/** Imported by path rather than by a specifier, so esbuild leaves it alone. The browser keeps the module. */
function loadDrawer(): Promise<typeof import('./draw')> {
  const path: string = FLOWCHART_MODULE;
  return import(/* @vite-ignore */ path);
}

/** The drawing of `source` for `theme`, when it was made before. */
export const flowchartKept = (source: string, theme: Theme): FlowchartImage | undefined =>
  drawings.get(keyOf(source, theme));

/**
 * Draws `source` for `theme`. Undefined when it can't be drawn: a mistake in the chart, or a drawing module that did
 * not load. The code block then shows the source, which is all there is to say, so nothing is reported.
 */
export async function flowchartImage(source: string, theme: Theme): Promise<FlowchartImage | undefined> {
  const kept = flowchartKept(source, theme);
  if (kept) return kept;
  try {
    const { svg, width, height } = await (await loadDrawer()).drawFlowchart(source, theme);
    return keep(keyOf(source, theme), {
      src: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`,
      width,
      height,
    });
  } catch {
    return undefined;
  }
}
