/** What an Office file can hold that isn't text, by the last word of the drawing's type. */
const DRAWINGS: ReadonlyMap<string, string> = new Map([
  ['picture', 'picture'],
  ['chart', 'chart'],
  ['chartex', 'chart'],
  ['diagram', 'diagram'],
]);

/** The mark left where something that isn't text stands, with the description its author gave it. */
export const drawingMark = (what: string, description: string | undefined): string =>
  description?.trim() ? `[${what}: ${description.trim().replace(/\s+/g, ' ')}]` : `[${what}]`;

/** drawingMark by the type a drawing gives itself; undefined for a shape, whose text is read. */
export function graphicMark(type: string | undefined, description: string | undefined): string | undefined {
  const what = DRAWINGS.get(type?.split('/').at(-1) ?? '');
  return what && drawingMark(what, description);
}
