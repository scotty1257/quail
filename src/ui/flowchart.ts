import { stripVTControlCharacters } from 'node:util';
import stringWidth from 'string-width';
import { displaySafe } from '../util/text';

/** A flowchart as rows of box-drawing characters, and the columns its widest row takes. */
export interface FlowchartDrawing {
  rows: string[];
  columns: number;
}

let loading: Promise<void> | undefined;
/** The load is over, whether or not it worked. */
let settled = false;
let render: ((source: string) => string) | undefined;

/** Drawings by source, undefined for one that can't be drawn: a live reply asks again on every chunk. */
const drawings = new Map<string, FlowchartDrawing | undefined>();
const DRAWINGS_KEPT = 50;

/**
 * Loads Mermaid, once (about 50 ms, so only when a chart appears). Its text output is asked for up front, because
 * drawing is synchronous here and Mermaid otherwise fetches it at the first drawing. When the load fails, charts stay
 * source.
 */
export function loadFlowcharts(): Promise<void> {
  loading ??= load()
    .catch(() => {})
    .finally(() => {
      settled = true;
    });
  return loading;
}

/**
 * The most arrows a chart is drawn with. Drawing holds up the whole app, and one short line (`A & B --> C & D`) makes
 * an arrow for every pair: 1,600 took 8 seconds, 100 take one at worst. Mermaid counts them before it draws, and lets
 * no chart raise the limit.
 */
const MAX_ARROWS = 100;

async function load(): Promise<void> {
  const [{ createMermaid }, { flowchart }, { ascii }] = await Promise.all([
    import('@mermaid-js/mermaid-base'),
    import('@mermaid-js/diagram-flowchart'),
    import('@mermaid-js/diagram-flowchart/ascii'),
  ]);
  const mermaid = createMermaid();
  await mermaid.registerPlugins([{ ...flowchart, ascii }]);
  mermaid.initialize({ maxEdges: MAX_ARROWS });
  await mermaid.preload({ types: ['flowchart'], formats: ['ascii'] });
  render = (source) => mermaid.renderSync(source, { format: 'ascii' }).text;
}

/** Whether a load has begun. */
export const flowchartsLoading = (): boolean => loading !== undefined;

/** Whether charts can be drawn now. */
export const flowchartsLoaded = (): boolean => render !== undefined;

const MERMAID_FENCE = /(?:`{3}|~{3})[ \t]*mermaid/i;

/**
 * Loads Mermaid when one of `texts` holds a chart. For a conversation about to be replayed: its answers are printed
 * once, so a chart has to be drawable by then.
 */
export async function loadFlowchartsFor(texts: Iterable<string>): Promise<void> {
  for (const text of texts) if (MERMAID_FENCE.test(text)) return loadFlowcharts();
}

/**
 * Whether an answer with `text` in it can be printed for good: it holds no chart, or the load is over. Otherwise
 * starts the load. What is printed once is never drawn again, so a chart that beat Mermaid would stay source.
 */
export function flowchartsReady(text: string): boolean {
  if (settled || !MERMAID_FENCE.test(text)) return true;
  void loadFlowcharts();
  return false;
}

/** A line break as an entity, in HTML's spelling or Mermaid's (`#10;`): drawn, it would cut a row of its box in two. */
const LINE_BREAK_ENTITY = /[&#]#?(?:0*1[03]|x0*[ad]|newline);/i;

/** The drawing of a chart, or undefined when it has a mistake, draws nothing, or Mermaid isn't loaded. */
export function drawFlowchart(source: string): FlowchartDrawing | undefined {
  if (!render) return undefined;
  if (drawings.has(source)) return drawings.get(source);
  const drawing = drawn(source, render);
  if (drawings.size >= DRAWINGS_KEPT) drawings.delete(drawings.keys().next().value ?? '');
  drawings.set(source, drawing);
  return drawing;
}

/**
 * Mermaid decodes entities in labels, so an escape can come out that was not one in the source. Taking it out of the
 * drawing would leave its box crooked, so a chart with one is not drawn.
 */
function drawn(source: string, toText: (source: string) => string): FlowchartDrawing | undefined {
  if (LINE_BREAK_ENTITY.test(source)) return undefined;
  try {
    const text = toText(stripVTControlCharacters(source));
    if (!text.trim() || text.includes('\t') || displaySafe(stripVTControlCharacters(text)) !== text) return undefined;
    const rows = text.split('\n').map((row) => row.trimEnd());
    return { rows, columns: Math.max(...rows.map((row) => stringWidth(row))) };
  } catch {
    return undefined;
  }
}
