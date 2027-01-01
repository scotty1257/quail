import type { ThemeName } from '../../../src/art/pagethemes';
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
const keyOf = (source: string, theme: Theme, name: ThemeName = 'fjord') => `${theme} ${name}\n${source}`;

function keep(key: string, image: FlowchartImage): FlowchartImage {
  drawings.set(key, image);
  if (drawings.size > KEPT) drawings.delete(drawings.keys().next().value as string);
  return image;
}

/** How many loads of the module have failed: each try after a failure asks at an address of its own. */
let failures = 0;

/**
 * Imported by path rather than by a specifier, so esbuild leaves it alone. The browser keeps the module, and WebKit
 * keeps a failure to load it too: without a new address, one lost request (a deploy, a phone offline for a moment)
 * would leave every later chart as source until the page is loaded again.
 */
async function loadDrawer(): Promise<typeof import('./draw')> {
  const tried = failures;
  const path: string = tried ? `${FLOWCHART_MODULE}?retry=${tried}` : FLOWCHART_MODULE;
  try {
    return await import(/* @vite-ignore */ path);
  } catch (error) {
    // Charts that failed together count once.
    failures = tried + 1;
    throw error;
  }
}

/** The drawing of `source` for `theme` in the theme `name`, when it was made before. */
export const flowchartKept = (source: string, theme: Theme, name?: ThemeName): FlowchartImage | undefined =>
  drawings.get(keyOf(source, theme, name));

/**
 * Draws `source` for `theme`. Undefined when it can't be drawn: a mistake in the chart, or a drawing module that did
 * not load. The code block then shows the source, which is all there is to say, so nothing is reported.
 */
export async function flowchartImage(
  source: string,
  theme: Theme,
  name?: ThemeName,
): Promise<FlowchartImage | undefined> {
  const kept = flowchartKept(source, theme, name);
  if (kept) return kept;
  try {
    const { svg, width, height } = await (await loadDrawer()).drawFlowchart(source, theme, name);
    return keep(keyOf(source, theme, name), {
      src: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`,
      width,
      height,
    });
  } catch {
    return undefined;
  }
}
