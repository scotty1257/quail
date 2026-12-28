import { imageMime } from '../tools/toolimages';
import { OfficePackage } from './package';
import { DocumentError } from './text';

/** The kinds of document quail reads the text of. */
export type DocumentKind = 'pdf' | 'word' | 'excel' | 'powerpoint';

/** Each kind in words, as a sentence about a file names it. */
export const KIND_WORDS: Readonly<Record<DocumentKind, string>> = {
  pdf: 'a PDF',
  word: 'a Word document',
  excel: 'an Excel workbook',
  powerpoint: 'a PowerPoint presentation',
};

/** What a file that isn't text can be, as far as read_file opens it. */
export type FileKind = DocumentKind | 'picture';

const ZIP = Buffer.from('PK\x03\x04', 'latin1');
/** The container of Office's formats before 2007, and of a new file that has a password. */
const COMPOUND = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);

const startsWith = (bytes: Buffer, signature: Buffer) => bytes.subarray(0, signature.length).equals(signature);

/** The part names that only an Office file has, as its zip directory lists them. */
const OFFICE_NAMES = ['word/document', 'xl/workbook', 'ppt/presentation'];
const CONTENT_TYPES = '[Content_Types].xml';

/** Whether these bytes, which may be a part of a zip, name what an Office file has in it. */
export const namesOffice = (bytes: Buffer): boolean =>
  bytes.includes(CONTENT_TYPES) && OFFICE_NAMES.some((name) => bytes.includes(name));

/** How much of a file's start tells whether it may be one of the kinds here. */
export const HEAD_BYTES = 4096;

/** `%PDF-1.7` at the very start, but for a byte-order mark or blanks: a text that only mentions it stays text. */
export const isPdf = (head: Buffer): boolean => /^(?:\xef\xbb\xbf)?\s*%PDF-\d/.test(head.toString('latin1', 0, 64));

/** Pictures macOS can convert to a type that models read: a TIFF, a BMP, or a photo in one of HEIF's brands. */
const CONVERTIBLE = /^(?:II\*\0|MM\0\*|BM.{4}\0{4}|\0{3}.ftyp(?:hei[cxms]|hev[cxms]|mif1|msf1|avif))/s;

/**
 * Whether a file that starts with `head` is a picture. Every kind of picture has a zero byte near its start and text
 * has none, so a text that starts with `GIF89a` or `BM` stays text.
 */
function isPicture(bytes: Buffer): boolean {
  const start = bytes.subarray(0, HEAD_BYTES);
  return start.includes(0) && (imageMime(start) !== undefined || CONVERTIBLE.test(start.toString('latin1', 0, 32)));
}

/** Whether a file whose first HEAD_BYTES are `head` may be one of the kinds here, so that it is worth loading whole. */
export const mayBeDocument = (head: Buffer): boolean =>
  isPdf(head) || startsWith(head, ZIP) || startsWith(head, COMPOUND) || isPicture(head);

/** Whether an old container has a stream called `name`: an entry of its directory, laid out as the format says. */
function hasStream(bytes: Buffer, name: string): boolean {
  const written = Buffer.from(`${name}\0`, 'utf16le');
  for (let at = bytes.indexOf(written); at >= 0; at = bytes.indexOf(written, at + 1))
    if (bytes[at + 64] === written.length && bytes[at + 66] === 2) return true;
  return false;
}

/** The old formats by the stream that only they have: what made the file, and what to save it as. */
const OLD_FORMATS = [
  { stream: 'WordDocument', program: 'Word', extension: '.docx' },
  { stream: 'PowerPoint Document', program: 'PowerPoint', extension: '.pptx' },
  { stream: 'Workbook', program: 'Excel', extension: '.xlsx' },
  { stream: 'Book', program: 'Excel', extension: '.xlsx' },
];

/** Refuses a password-protected Office file and one of an old format. Any other old container is no document. */
function refuseCompound(bytes: Buffer, name: string): void {
  if (hasStream(bytes, 'EncryptedPackage'))
    throw new DocumentError(
      `${name} is protected with a password, so quail can't open it. Ask the user for a copy without a password.`,
    );
  const old = OLD_FORMATS.find(({ stream }) => hasStream(bytes, stream));
  if (old)
    throw new DocumentError(
      `${name} is in the old format of ${old.program}, which quail can't read. Ask the user to open it in ${old.program} and save it as ${old.extension}.`,
    );
}

/** The kind of Office file by the type its package gives the main part. */
function officeKind(type: string, name: string): DocumentKind | undefined {
  if (/ms-excel\.sheet\.binary/i.test(type))
    throw new DocumentError(
      `${name} is in Excel's binary format, which quail can't read. Ask the user to open it in Excel and save it as .xlsx.`,
    );
  if (/wordprocessingml|ms-word/i.test(type)) return 'word';
  if (/spreadsheetml|ms-excel/i.test(type)) return 'excel';
  if (/presentationml|ms-powerpoint/i.test(type)) return 'powerpoint';
  return undefined;
}

function zipKind(bytes: Buffer, name: string): DocumentKind | undefined {
  try {
    const type = new OfficePackage(bytes, name).main()?.type;
    return type === undefined ? undefined : officeKind(type, name);
  } catch (e) {
    // A zip that can't be read is only called a damaged Office file when its bytes still say that it was one.
    if (e instanceof DocumentError && !namesOffice(bytes)) return undefined;
    throw e;
  }
}

/**
 * What the file `name` with these bytes is, going by them alone: undefined for text and for any other kind of file.
 * Throws a DocumentError for a document that quail knows but can't read.
 */
export function kindOf(bytes: Buffer, name: string): FileKind | undefined {
  if (isPdf(bytes)) return 'pdf';
  if (isPicture(bytes)) return 'picture';
  if (startsWith(bytes, COMPOUND)) refuseCompound(bytes, name);
  return startsWith(bytes, ZIP) ? zipKind(bytes, name) : undefined;
}
