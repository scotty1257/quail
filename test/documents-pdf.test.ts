import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openDocument } from '../src/documents';
import { MacScriptError, runMacScript } from '../src/util/macscript';
import { tempDir } from './helpers';
import { pdf } from './office-files';

// The real one, but for the tests that say what it does. test/macscript.test.ts covers what a script can't do.
vi.mock('../src/util/macscript', async (load) => {
  const real = await load<typeof import('../src/util/macscript')>();
  return { ...real, runMacScript: vi.fn(real.runMacScript) };
});

const NAME = 'report';

/** Opens a PDF with these bytes. */
function open(bytes: Buffer, signal = new AbortController().signal) {
  const path = join(tempDir('pdf'), 'a "strange" name');
  writeFileSync(path, bytes);
  return openDocument(path, { name: NAME, size: bytes.length, signal });
}

afterEach(() => vi.restoreAllMocks());

/** The same PDF behind a password, by the PDFKit of this Mac. */
function locked(bytes: Buffer): Buffer {
  const script = `
ObjC.import('PDFKit');
function run([base64]) {
  const file = $.NSData.alloc.initWithBase64EncodedStringOptions(base64, 0);
  const options = $({ kCGPDFContextUserPassword: 'secret', kCGPDFContextOwnerPassword: 'secret' });
  const made = $.PDFDocument.alloc.initWithData(file).dataRepresentationWithOptions(options);
  return ObjC.unwrap(made.base64EncodedStringWithOptions(0));
}`;
  const args = ['-l', 'JavaScript', '-e', script, bytes.toString('base64')];
  return Buffer.from(spawnSync('/usr/bin/osascript', args, { encoding: 'utf8' }).stdout.trim(), 'base64');
}

describe.skipIf(process.platform !== 'darwin')('a PDF as text, by macOS', { timeout: 60_000 }, () => {
  it('has a line for each page, then its text', async () => {
    expect(await open(pdf(['Hello (world)', '', 'Last page']))).toEqual({
      what: 'a PDF with 3 pages',
      lines: [
        '── page 1 of 3 ──',
        'Hello (world)',
        '── page 2 of 3 ──',
        '(This page has no text. It may be a picture.)',
        '── page 3 of 3 ──',
        'Last page',
      ],
    });
  });

  it('says what is wrong with one that has none to give', async () => {
    await expect(open(pdf(['', '']))).rejects.toThrow(
      "report has 2 pages and no text: it is probably a scan, and quail can't read text in pictures. Ask the user what it says, or for a copy with text.",
    );
    await expect(open(locked(pdf(['x'])))).rejects.toThrow(
      "report is protected with a password, so quail can't open it. Ask the user for a copy without a password.",
    );
    await expect(open(Buffer.from('%PDF-1.4\n\xff\xfe and nothing more', 'latin1'))).rejects.toThrow(
      "report can't be opened: it is a damaged PDF. Ask the user for another copy.",
    );
  });

  it('says so when macOS takes too long over one, or fails on it', async () => {
    vi.mocked(runMacScript).mockRejectedValueOnce(new MacScriptError('', true));
    await expect(open(pdf(['x']))).rejects.toThrow(
      "report couldn't be opened: macOS took too long over it. Ask the user for the pages that matter, in a file of their own.",
    );
    vi.mocked(runMacScript).mockRejectedValueOnce(new MacScriptError('', false));
    await expect(open(pdf(['x']))).rejects.toThrow("report couldn't be opened: macOS's PDF reader failed on it.");
    vi.mocked(runMacScript).mockResolvedValueOnce('not an answer');
    await expect(open(pdf(['x']))).rejects.toThrow("report couldn't be opened: macOS's PDF reader failed on it.");
  });

  it('ends with the turn', async () => {
    const stop = new AbortController();
    const reading = open(pdf(['x']), stop.signal);
    setTimeout(() => stop.abort(), 5);
    await expect(reading).rejects.toThrow(/abort/i);
  });

  it('leaves a text about PDFs alone, also one that shows how they end', async () => {
    expect(await open(Buffer.from('%PDF-1.4\n%%EOF, says the manual\n'))).toBeUndefined();
    expect(await open(Buffer.from('%PDF-1.4\nstartxref\n0\n%%EOF, says the manual\n'))).toBeUndefined();
  });
});

it('says that PDFs need a Mac where there is none, and starts nothing', async () => {
  vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
  await expect(open(pdf(['x']))).rejects.toThrow(
    'report is a PDF, and quail can open those only on a Mac. Ask the user for its text, or for a Word copy (.docx).',
  );
});
