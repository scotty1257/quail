import { headText } from '../util/text';

/** What an Office file can hold that isn't text, by the last word of the drawing's type. */
const DRAWINGS: ReadonlyMap<string, string> = new Map([
  ['picture', 'picture'],
  ['chart', 'chart'],
  ['chartex', 'chart'],
  ['diagram', 'diagram'],
]);

/** The longest description that is given: one in the file may be named by any number of pictures. */
const MAX_DESCRIPTION_CHARS = 500;

/** The mark left where something that isn't text stands, with the description its author gave it. */
export function drawingMark(what: string, description: string | undefined): string {
  const words = headText(description ?? '', MAX_DESCRIPTION_CHARS)
    .trim()
    .replace(/\s+/g, ' ');
  const isCut = description !== undefined && description.length > MAX_DESCRIPTION_CHARS;
  return words ? `[${what}: ${words}${isCut ? '…' : ''}]` : `[${what}]`;
}

/** drawingMark by the type a drawing gives itself; undefined for a shape, whose text is read. */
export function graphicMark(type: string | undefined, description: string | undefined): string | undefined {
  const what = DRAWINGS.get(type?.split('/').at(-1) ?? '');
  return what && drawingMark(what, description);
}
