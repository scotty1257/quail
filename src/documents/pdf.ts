import { countOf } from '../util/count';
import { hasMacScripts, MacScriptError, runMacScript } from '../util/macscript';
import { DocumentError, type DocumentText, MAX_TEXT_CHARS, TextLines } from './text';

/**
 * macOS's own PDFKit, called from osascript: every Mac has both. It stops after the page that passes `most` characters,
 * and takes no more than that of one page, so what it prints has an end. A manual of 158 pages took 0.6 s.
 */
const READ = `
ObjC.import('PDFKit');
function run([most]) {
  const file = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;
  const pdf = $.PDFDocument.alloc.initWithData(file);
  if (pdf.isNil()) return JSON.stringify({ problem: 'damaged' });
  if (pdf.isLocked) return JSON.stringify({ problem: 'locked' });
  const count = Number(pdf.pageCount);
  const pages = [];
  let size = 0;
  for (let i = 0; i < count && size < Number(most); i++) {
    const page = pdf.pageAtIndex(i);
    const text = page.isNil() ? '' : ObjC.unwrap(page.string) || '';
    size += text.length;
    pages.push(text.slice(0, Number(most)));
  }
  return JSON.stringify({ count, pages });
}`;

/** Whether this computer can open PDFs: only macOS has PDFKit, and quail never uses it outside the sandbox. */
export const canReadPdf = hasMacScripts;

/** The bytes start as a PDF does, and PDFKit finds none in them. */
export class DamagedPdf extends DocumentError {}

/** What the script says of a PDF. */
type Answer = { problem: string } | { count: number; pages: string[] };

async function askPdfKit(input: Buffer, name: string, signal: AbortSignal): Promise<Answer> {
  try {
    return JSON.parse(await runMacScript({ script: READ, args: [String(MAX_TEXT_CHARS)], input }, signal)) as Answer;
  } catch (e) {
    signal.throwIfAborted();
    throw new DocumentError(
      e instanceof MacScriptError && e.isSlow
        ? `${name} couldn't be opened: macOS took too long over it. Ask the user for the pages that matter, in a file of their own.`
        : `${name} couldn't be opened: macOS's PDF reader failed on it. Ask the user for another copy, or for its text.`,
    );
  }
}

/** The text of the PDF with these bytes, page by page. `name` is the file as messages call it. */
export async function readPdf(bytes: Buffer, name: string, signal: AbortSignal): Promise<DocumentText> {
  if (!canReadPdf())
    throw new DocumentError(
      `${name} is a PDF, and quail can open those only on a Mac. Ask the user for its text, or for a Word copy (.docx).`,
    );
  const answer = await askPdfKit(bytes, name, signal);
  if (!('problem' in answer)) return pdfText(answer, name);
  if (answer.problem === 'locked')
    throw new DocumentError(
      `${name} is protected with a password, so quail can't open it. Ask the user for a copy without a password.`,
    );
  throw new DamagedPdf(`${name} can't be opened: it is a damaged PDF. Ask the user for another copy.`);
}

function pdfText({ count, pages }: { count: number; pages: string[] }, name: string): DocumentText {
  if (!pages.some((page) => page.trim()))
    throw new DocumentError(
      `${name} has ${countOf(count, 'page')} and no text: it is probably a scan, and quail can't read text in pictures. Ask the user what it says, or for a copy with text.`,
    );
  const out = new TextLines();
  for (const [i, page] of pages.entries()) {
    out.add(`── page ${i + 1} of ${count} ──`);
    out.add(page.trim() ? page : '(This page has no text. It may be a picture.)');
  }
  // The script stopped at the same length as TextLines does, which then says so.
  return { what: `a PDF with ${countOf(count, 'page')}`, lines: out.all() };
}
