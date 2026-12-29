import { DocumentError, type DocumentText, openDocument } from '../documents';
import { MAX_PICTURE_BYTES, openedPicture } from '../documents/picture';
import { bytes as inMegabytes } from '../util/format';
import type { FilePlace } from '../util/plainfile';
import type { ToolContext, ToolResult } from './registry';

/** What read_file answers for a file that isn't text: the text of a document, or a picture. */

/**
 * What stands between the number and the text of a line that was taken out of a document. A line of a text file has `│`
 * there, by which src/agent/seen.ts knows the lines that write_file and edit_file may go by. These are no lines of the
 * file, so they must never look like it.
 */
const DOCUMENT_BAR = '┊';

const refused = (output: string, summary: string): ToolResult => ({ output, isError: true, summary });

/** A picture for a model that sees it. One that doesn't is told so, and who can say what is in it. */
async function pictureResult(
  path: string,
  { picture, place }: { picture: Buffer; place?: FilePlace },
  ctx: ToolContext,
): Promise<ToolResult> {
  const sees = await (ctx.canSeeImages ?? (async () => false))(place);
  if (!sees)
    return refused(`${path} is a picture, and you can't be shown it. Ask the user what is in it.`, 'a picture');
  if (picture.length > MAX_PICTURE_BYTES)
    return refused(
      `${path} is a picture of ${inMegabytes(picture.length)}, and quail shows ones of up to ${MAX_PICTURE_BYTES / 1e6} MB. Ask the user for a smaller copy.`,
      'picture too large',
    );
  const shown = await openedPicture(picture, ctx.signal);
  if (!shown)
    return refused(
      `${path} is a picture of a kind you can't be shown, and quail couldn't convert it. Ask the user for a PNG or JPEG copy.`,
      "couldn't convert the picture",
    );
  return {
    output: `${path} is a picture. You see it here.`,
    summary: 'a picture',
    images: [shown.toString('base64')],
    pictureOf: place,
  };
}

/**
 * The file at `abs` as a document to read lines of, or the whole answer when it is a picture or can't be opened.
 * Undefined for a text file and for any other kind of file.
 */
export async function openForReading(
  path: string,
  abs: string,
  size: number,
  ctx: ToolContext,
): Promise<DocumentText | ToolResult | undefined> {
  try {
    const opened = await openDocument(abs, { name: path, size, signal: ctx.signal });
    return opened && 'picture' in opened ? await pictureResult(path, opened, ctx) : opened;
  } catch (e) {
    if (e instanceof DocumentError) return refused(e.message, "can't be opened");
    throw e;
  }
}

/** The largest number from 1 to `most` that `fits`, where every smaller one does too; 1 when none does. */
function mostThatFit(most: number, fits: (n: number) => boolean): number {
  let [low, high] = [1, most];
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (fits(middle)) low = middle;
    else high = middle - 1;
  }
  return low;
}

/**
 * The answer that shows `asked`, lines of `document` from line `start` on, and how many of them it shows. It ends
 * before it would be cut in the middle, and says where to read on: grep can't find the lines a cut takes out, as it
 * does in a text file.
 */
export function documentAnswer(
  document: DocumentText,
  { start, asked, maxChars }: { start: number; asked: string[]; maxChars: number },
  ctx: ToolContext,
): { output: string; shown: number } {
  const width = String(start + asked.length).length;
  const numbered = asked.map((line, i) => `${String(start + i).padStart(width)}${DOCUMENT_BAR}${line}`);
  const answer = (count: number) => {
    const next = start + count;
    const left = document.lines.length - next + 1;
    return [
      `[The text of ${document.what}. These are not the file's own lines: don't change it with edit_file or write_file.]`,
      ...numbered.slice(0, count),
      ...(left > 0 ? [`… ${left} more lines: read on with offset ${next}`] : []),
    ].join('\n');
  };
  const fits = (count: number) => {
    const text = answer(count);
    return text.length <= maxChars && ctx.fits?.(text, 'answer') !== false;
  };
  const shown = mostThatFit(asked.length, fits);
  return { output: answer(shown), shown };
}
