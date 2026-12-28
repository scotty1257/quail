import { chmodSync, existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDocument } from '../src/documents';
import { tempDir } from './helpers';
import { pdf } from './office-files';

const NAME = 'report';

/** Opens a PDF with these bytes. */
function open(bytes: Buffer, signal = new AbortController().signal) {
  const path = join(tempDir('pdf'), 'a "strange" name');
  writeFileSync(path, bytes);
  return openDocument(path, { name: NAME, size: bytes.length, signal });
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/** The real PDFKit: it asks no app for anything, and the tests' own osascript only says that it was run. */
describe.skipIf(process.platform !== 'darwin')('a PDF as text, by macOS', { timeout: 60_000 }, () => {
  beforeEach(() => vi.stubEnv('QUAIL_OSASCRIPT_BIN', '/usr/bin/osascript'));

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

  it('says that a scan has no text, and that a damaged one is damaged', async () => {
    await expect(open(pdf(['', '']))).rejects.toThrow(
      "report has 2 pages and no text: it is probably a scan, and quail can't read text in pictures. Ask the user what it says, or for a copy with text.",
    );
    await expect(open(Buffer.from('%PDF-1.4\nnothing more'))).rejects.toThrow(
      "report can't be opened: it is a damaged PDF. Ask the user for another copy.",
    );
  });
});

describe.skipIf(process.platform !== 'darwin')('the program that opens a PDF', () => {
  /** Stands in for osascript: a shell script, given a folder of its own as `$DIR`. Returns the folder. */
  function fake(script: string): string {
    const dir = tempDir('osascript');
    const path = join(dir, 'osascript');
    writeFileSync(path, `#!/bin/sh\nDIR='${dir}'\n${script}\n`);
    chmodSync(path, 0o755);
    vi.stubEnv('QUAIL_OSASCRIPT_BIN', path);
    return dir;
  }
  const PDF = pdf(['x']);

  it('gets the path as an argument, and none of quail’s environment', async () => {
    vi.stubEnv('OPENROUTER_API_KEY', 'secret');
    fake(
      'for last; do prev=$path; path=$last; done\nprintf \'{"count":1,"pages":["%s [%s]"]}\' "${prev##*/}" "$OPENROUTER_API_KEY"',
    );
    // The quotes in the name are the file's own, so the answer is no JSON, and that is an answer quail can't use.
    await expect(open(PDF)).rejects.toThrow("report couldn't be opened: macOS's PDF reader failed on it.");
    fake('printf \'{"count":1,"pages":["%s, key [%s]"]}\' "$2" "$OPENROUTER_API_KEY"');
    expect(await open(PDF)).toMatchObject({ lines: ['── page 1 of 1 ──', 'JavaScript, key []'] });
  });

  it('can write nothing and start nothing', async () => {
    const dir = fake('echo x > "$DIR/written"\nprintf \'{"count":1,"pages":["still here"]}\'');
    expect(await open(PDF)).toMatchObject({ lines: ['── page 1 of 1 ──', 'still here'] });
    expect(existsSync(join(dir, 'written'))).toBe(false);
    // A shell that can't start a program ends there and then.
    fake('/bin/echo x >/dev/null\nprintf \'{"count":1,"pages":["still here"]}\'');
    await expect(open(PDF)).rejects.toThrow("report couldn't be opened: macOS's PDF reader failed on it.");
  });

  it('says what is wrong with a PDF it could not read', async () => {
    fake('printf \'{"problem":"locked"}\'');
    await expect(open(PDF)).rejects.toThrow(
      "report is protected with a password, so quail can't open it. Ask the user for a copy without a password.",
    );
    fake('exit 1');
    await expect(open(PDF)).rejects.toThrow("report couldn't be opened: macOS's PDF reader failed on it.");
  });

  it('ends with the turn', async () => {
    fake('while :; do :; done');
    const stop = new AbortController();
    const reading = open(PDF, stop.signal);
    setTimeout(() => stop.abort(), 200);
    await expect(reading).rejects.toThrow(/abort/i);
  });
});

it('says that PDFs need a Mac where there is none, and starts nothing', async () => {
  vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
  await expect(open(pdf(['x']))).rejects.toThrow(
    'report is a PDF, and quail can open those only on a Mac. Ask the user for its text, or for a Word copy (.docx).',
  );
});
