import { readExcel } from './excel';
import { namesOffice } from './kind';
import { OfficePackage } from './package';
import { readPowerPoint } from './powerpoint';
import { DocumentError, type DocumentText } from './text';
import { readWord } from './word';

/**
 * Office files as text. A file can be made to take for ever or all the memory there is, whatever care the readers
 * take, so quail runs this in a thread of its own (openoffice.ts) and never on its main one.
 */

/** What reads a document of the type its package gives the main part. Undefined for a package of another kind. */
function readerOf(type: string, name: string): typeof readWord | undefined {
  if (/ms-excel\.sheet\.binary/i.test(type))
    throw new DocumentError(
      `${name} is in Excel's binary format, which quail can't read. Ask the user to open it in Excel and save it as .xlsx.`,
    );
  if (/wordprocessingml|ms-word/i.test(type)) return readWord;
  if (/spreadsheetml|ms-excel/i.test(type)) return readExcel;
  if (/presentationml|ms-powerpoint/i.test(type)) return readPowerPoint;
  return undefined;
}

/** The part that holds the document itself. */
type Main = { part: string; type: string };

/** The package in these bytes and its main part; undefined for a zip that is no such package. */
function openPackage(bytes: Buffer, name: string): { pack: OfficePackage; main: Main } | undefined {
  try {
    const pack = new OfficePackage(bytes, name);
    const main = pack.main();
    return main && { pack, main };
  } catch (e) {
    // A zip that can't be read is only called a damaged Office file when its bytes still say that it was one.
    if (!(e instanceof DocumentError) || namesOffice(bytes)) throw e;
    return undefined;
  }
}

/**
 * The text of the Office file `name` with these bytes, which are a zip; undefined when it is a zip of another kind.
 * Throws a DocumentError for one that can't be read.
 */
export function readOffice(bytes: Buffer, name: string): DocumentText | undefined {
  const opened = openPackage(bytes, name);
  const read = opened && readerOf(opened.main.type, name);
  if (!opened || !read) return undefined;
  const { pack, main } = opened;
  if (!pack.has(main.part))
    throw new DocumentError(`${name} is damaged: the document in it is missing. Ask the user for another copy.`);
  return read(pack, main.part);
}
