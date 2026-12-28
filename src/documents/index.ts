import { bytes as inMegabytes } from '../util/format';
import { plainFilePart, readPlainFile } from '../util/plainfile';
import { readExcel } from './excel';
import { type DocumentKind, HEAD_BYTES, isPdf, KIND_WORDS, kindOf, mayBeDocument, namesOffice } from './kind';
import { OfficePackage } from './package';
import { canReadPdf, readPdf } from './pdf';
import { readPowerPoint } from './powerpoint';
import { DocumentError, type DocumentText } from './text';
import { readWord } from './word';

/**
 * Files that aren't text and that read_file opens all the same: PDFs, Word, Excel and PowerPoint files, and pictures.
 * What a file is comes from its bytes alone, never from its name.
 */
export { DocumentError, type DocumentText } from './text';

/** The largest file opened as a document: all of it is held while it is read. */
export const MAX_DOCUMENT_BYTES = 50_000_000;

/** How much of a zip too large to load is read to tell what it is: the names of some ten thousand parts, at its end. */
const TAIL_BYTES = 1 << 20;

/** A document as text, or the bytes of a picture. */
export type Opened = DocumentText | { picture: Buffer };

/** The file is a PDF or an Office file that quail doesn't load for its size. */
const tooLarge = (name: string, size: number) =>
  new DocumentError(
    `${name} is ${inMegabytes(size)}, and quail opens documents of up to ${MAX_DOCUMENT_BYTES / 1e6} MB. Ask the user for the part of it that matters, in a file of its own.`,
  );

const READERS: Readonly<Record<Exclude<DocumentKind, 'pdf'>, typeof readWord>> = {
  word: readWord,
  excel: readExcel,
  powerpoint: readPowerPoint,
};

/** An Office file as text. */
function readOffice(kind: Exclude<DocumentKind, 'pdf'>, bytes: Buffer, name: string): DocumentText {
  const pack = new OfficePackage(bytes, name);
  const main = pack.main();
  if (!main || !pack.has(main.part))
    throw new DocumentError(`${name} is damaged: the document in it is missing. Ask the user for another copy.`);
  return READERS[kind](pack, main.part);
}

/**
 * Opens the file at the absolute path `path` when it is a document or a picture: undefined for a text file and for any
 * other. Throws a DocumentError when it is one that quail can't read. `name` is the file as messages call it, and
 * `size` its length in bytes.
 */
export async function openDocument(
  path: string,
  { name, size, signal }: { name: string; size: number; signal: AbortSignal },
): Promise<Opened | undefined> {
  const head = await plainFilePart(path, 0, HEAD_BYTES);
  if (!mayBeDocument(head)) return undefined;
  if (size > MAX_DOCUMENT_BYTES) {
    if (isPdf(head) || namesOffice(await plainFilePart(path, size - TAIL_BYTES, TAIL_BYTES)))
      throw tooLarge(name, size);
    return undefined;
  }
  const bytes = await readPlainFile(path);
  const kind = kindOf(bytes, name);
  if (kind === undefined) return undefined;
  if (kind === 'picture') return { picture: bytes };
  return kind === 'pdf' ? readPdf(path, name, signal) : readOffice(kind, bytes, name);
}

/**
 * Why a document that a message names isn't attached to it, though the model can open it; undefined for any other file.
 * It never throws: a document that quail can't read is one more file that isn't text.
 */
export function whyNotAttached(bytes: Buffer): string | undefined {
  try {
    const kind = kindOf(bytes, 'it');
    if (kind === undefined || kind === 'picture') return undefined;
    if (kind === 'pdf' && !canReadPdf()) return 'it is a PDF, which quail can open only on a Mac';
    return `it is ${KIND_WORDS[kind]}, which read_file opens`;
  } catch (e) {
    if (e instanceof DocumentError) return undefined;
    throw e;
  }
}
