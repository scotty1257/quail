import { isUtf8 } from 'node:buffer';
import { bytes as inMegabytes } from '../util/format';
import { type FilePlace, plainFilePart, readPlacedFile } from '../util/plainfile';
import { HEAD_BYTES, isPdf, kindOf, mayBeDocument, namesOffice, officeWords } from './kind';
import { openOffice } from './openoffice';
import { canReadPdf, DamagedPdf, readPdf } from './pdf';
import { DocumentError, type DocumentText } from './text';

/**
 * Files that aren't text and that read_file opens all the same: PDFs, Word, Excel and PowerPoint files, and pictures.
 * What a file is comes from its bytes alone, never from its name.
 */
export { DocumentError, type DocumentText } from './text';

/** The largest file opened as a document: all of it is held while it is read. */
export const MAX_DOCUMENT_BYTES = 50_000_000;

/** How much of a zip too large to load is read to tell what it is: the names of some ten thousand parts, at its end. */
const TAIL_BYTES = 1 << 20;

/** A document as text, or the bytes of a picture and where the file they came from is. */
export type Opened = DocumentText | { picture: Buffer; place?: FilePlace };

/** The file is a PDF or an Office file that quail doesn't load for its size. */
const tooLarge = (name: string, size: number) =>
  new DocumentError(
    `${name} is ${inMegabytes(size)}, and quail opens documents of up to ${MAX_DOCUMENT_BYTES / 1e6} MB. Ask the user for the part of it that matters, in a file of its own.`,
  );

const isAllText = (bytes: Buffer): boolean => isUtf8(bytes) && !bytes.includes(0);

/** Whether bytes that start as a PDF does are only a text about one: a PDF ends with where its index starts. */
const isTextOnPdfs = (bytes: Buffer): boolean => isAllText(bytes) && !bytes.includes('startxref');

/** The text of a PDF; undefined for a text file that only starts like one. */
async function openPdf(bytes: Buffer, name: string, signal: AbortSignal): Promise<DocumentText | undefined> {
  if (isTextOnPdfs(bytes)) return undefined;
  try {
    return await readPdf(bytes, name, signal);
  } catch (e) {
    if (e instanceof DamagedPdf && isAllText(bytes)) return undefined;
    throw e;
  }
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
  const { bytes, place } = await readPlacedFile(path);
  const kind = kindOf(bytes, name);
  if (kind === undefined) return undefined;
  if (kind === 'picture') return { picture: bytes, place };
  return kind === 'pdf' ? openPdf(bytes, name, signal) : openOffice(bytes, name, signal);
}

/**
 * Why a document that a message names isn't attached to it; undefined for any other file. `opens` says whether the
 * model has read_file to open it with. It runs on quail's main thread and never throws, so it unpacks nothing: a
 * document that quail can't read is one more file that isn't text.
 */
export function whyNotAttached(bytes: Buffer, opens: boolean): string | undefined {
  const isRealPdf = isPdf(bytes) && !isTextOnPdfs(bytes);
  const words = isRealPdf ? 'a PDF' : officeWords(bytes);
  if (words === undefined) return undefined;
  if (isRealPdf && opens && !canReadPdf()) return 'it is a PDF, which quail can open only on a Mac';
  return opens ? `it is ${words}, which read_file opens` : `it is ${words}, not text`;
}
