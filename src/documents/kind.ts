import { ModelError } from '../model3d/mesh';
import { zipEntries } from '../model3d/read/zip';
import { imageMime } from '../tools/toolimages';
import { DocumentError } from './text';

/**
 * What a file that isn't text can be, as far as read_file opens it. Most `zip`s are no document: only office.ts, which
 * reads what is in one, can tell.
 */
type FileKind = 'pdf' | 'picture' | 'zip';

const ZIP = Buffer.from('PK\x03\x04', 'latin1');
/** The container of Office's formats before 2007, and of a new file that has a password. */
const COMPOUND = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);

const startsWith = (bytes: Buffer, signature: Buffer) => bytes.subarray(0, signature.length).equals(signature);

/** The start of the name that only the main part of an Office file has, and what the file is in words. */
const OFFICE_PARTS = [
  { start: 'word/document', words: 'a Word document' },
  { start: 'xl/workbook', words: 'an Excel workbook' },
  { start: 'ppt/presentation', words: 'a PowerPoint presentation' },
];
const CONTENT_TYPES = '[Content_Types].xml';

/** Whether these bytes, which may be a part of a zip, name what an Office file has in it. */
export const namesOffice = (bytes: Buffer): boolean =>
  bytes.includes(CONTENT_TYPES) && OFFICE_PARTS.some(({ start }) => bytes.includes(start));

/**
 * What the Office file with these bytes is in words, by the names in its zip alone. Nothing is unpacked, so it is safe
 * on quail's main thread for a file from anywhere. Undefined for any other file, and for a damaged one.
 */
export function officeWords(bytes: Buffer): string | undefined {
  if (!startsWith(bytes, ZIP) || !namesOffice(bytes)) return undefined;
  try {
    const names = zipEntries(bytes, '').map((entry) => entry.name);
    const isMain = (name: string, start: string) => name.startsWith(start) && name.endsWith('.xml');
    return OFFICE_PARTS.find(({ start }) => names.some((name) => isMain(name, start)))?.words;
  } catch (e) {
    if (e instanceof ModelError) return undefined;
    throw e;
  }
}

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

/**
 * What the file `name` with these bytes is, going by them alone: undefined for text and for any other kind of file.
 * Throws a DocumentError for a document that quail knows but can't read.
 */
export function kindOf(bytes: Buffer, name: string): FileKind | undefined {
  if (isPdf(bytes)) return 'pdf';
  if (isPicture(bytes)) return 'picture';
  if (startsWith(bytes, COMPOUND)) refuseCompound(bytes, name);
  return startsWith(bytes, ZIP) ? 'zip' : undefined;
}
