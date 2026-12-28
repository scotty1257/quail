import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { promisify } from 'node:util';
import { countOf } from '../util/count';
import { DocumentError, type DocumentText, MAX_TEXT_CHARS, TextLines } from './text';

const run = promisify(execFile);

/**
 * macOS's own PDFKit, called from osascript: every Mac has both. It stops after the page that passes `most` characters,
 * and takes no more than that of one page, so what it prints has an end.
 */
const READ = `
ObjC.import('PDFKit');
function run([path, most]) {
  const pdf = $.PDFDocument.alloc.initWithURL($.NSURL.fileURLWithPath(path));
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

/**
 * A PDF can come from anywhere, and PDFKit has had holes before. So the program that opens it may read files and print,
 * and nothing else: no network, no writing, no asking other apps, and no program of its own.
 */
const PROFILE = [
  '(version 1)',
  '(allow default)',
  '(deny network*)',
  '(deny file-write*)',
  '(allow file-write* (literal "/dev/null"))',
  '(deny appleevent-send)',
  '(deny process-fork)',
].join('');

const SANDBOX = '/usr/bin/sandbox-exec';

/**
 * The osascript that opens PDFs. Unlike osascriptBin it doesn't mind another HOME: that one keeps scripts for the apps
 * and the screen from whoever is logged in, and this script only opens the file it is given.
 */
const osascript = () => process.env.QUAIL_OSASCRIPT_BIN || '/usr/bin/osascript';

/** How long a PDF may take. One of two pages took 0.14 s, most of it to start, and a manual of 158 pages 0.6 s. */
const TIMEOUT_MS = 60_000;

/** Room for twice MAX_TEXT_CHARS (the last page may double it) as JSON, in which a character can take six bytes. */
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

/** Whether this computer can open PDFs: only macOS has PDFKit, and quail never uses it outside the sandbox. */
export const canReadPdf = (): boolean => process.platform === 'darwin' && existsSync(SANDBOX);

/** What the script says of a PDF. */
type Answer = { problem: string } | { count: number; pages: string[] };

async function askPdfKit(path: string, name: string, signal: AbortSignal): Promise<Answer> {
  const args = ['-p', PROFILE, osascript(), '-l', 'JavaScript', '-e', READ, path, String(MAX_TEXT_CHARS)];
  try {
    const { stdout } = await run(SANDBOX, args, {
      signal,
      timeout: TIMEOUT_MS,
      killSignal: 'SIGKILL',
      maxBuffer: MAX_OUTPUT_BYTES,
      env: {}, // it needs none, and quail's holds keys
    });
    return JSON.parse(stdout) as Answer;
  } catch (e) {
    signal.throwIfAborted();
    const isSlow = (e as { killed?: boolean }).killed === true;
    throw new DocumentError(
      isSlow
        ? `${name} couldn't be opened: macOS took too long over it. Ask the user for the pages that matter, in a file of their own.`
        : `${name} couldn't be opened: macOS's PDF reader failed on it. Ask the user for another copy, or for its text.`,
    );
  }
}

/** The text of the PDF at the absolute path `path`, page by page. `name` is the file as messages call it. */
export async function readPdf(path: string, name: string, signal: AbortSignal): Promise<DocumentText> {
  if (!canReadPdf())
    throw new DocumentError(
      `${name} is a PDF, and quail can open those only on a Mac. Ask the user for its text, or for a Word copy (.docx).`,
    );
  const answer = await askPdfKit(path, name, signal);
  if ('problem' in answer)
    throw new DocumentError(
      answer.problem === 'locked'
        ? `${name} is protected with a password, so quail can't open it. Ask the user for a copy without a password.`
        : `${name} can't be opened: it is a damaged PDF. Ask the user for another copy.`,
    );
  return pdfText(answer, name);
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
