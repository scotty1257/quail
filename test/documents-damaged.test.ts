import { closeSync, openSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DocumentError, openDocument } from '../src/documents';
import { tempDir } from './helpers';
import { compound, docx, docxEntries, officeEntries, para, pptx, relations, xlsx, zip } from './office-files';

/** Opens a file with these bytes, called `f`. `size` stands in for that of a file too large to write in a test. */
function open(bytes: Buffer, size = bytes.length) {
  const path = join(tempDir('damaged'), 'f');
  writeFileSync(path, bytes);
  return openDocument(path, { name: 'f', size, signal: new AbortController().signal });
}
/** Why a file with these bytes can't be read. */
const refusal = async (bytes: Buffer, size?: number): Promise<string> => {
  const e = await open(bytes, size).then(
    (opened) => opened,
    (thrown: unknown) => thrown,
  );
  if (!(e instanceof DocumentError)) throw new Error(`not refused: ${e}`);
  return e.message;
};

const DAMAGED = /^f can't be opened: it is damaged, or packed in a way quail doesn't read\. Ask the user to /;

describe('a document that can not be read says why, and what to do', () => {
  it('when it is cut short, or its parts are damaged', async () => {
    const whole = docx(para('hello'));
    expect(await refusal(whole.subarray(0, whole.length - 30))).toMatch(DAMAGED);
    const flipped = Buffer.from(whole);
    flipped[whole.indexOf('word/document.xml') + 40] ^= 0xff;
    expect(await refusal(flipped)).toMatch(DAMAGED);
    expect(await refusal(docx('<w:p><w:r'))).toMatch(DAMAGED);
    expect(await refusal(docx('<!DOCTYPE x [<!ENTITY a "b">]>'))).toMatch(DAMAGED);
    const empty = officeEntries('word/document.xml', 'wordprocessingml.document', {});
    expect(await refusal(zip(empty))).toBe(
      'f is damaged: the document in it is missing. Ask the user for another copy.',
    );
  });

  it('when a part unpacks to more than it says, or says that it unpacks to too much', async () => {
    const bomb = 'a'.repeat(5_000_000);
    const entries = docxEntries(para('x'));
    const liar = entries.map((e) => (e.name === 'word/document.xml' ? { ...e, data: bomb, size: 1000 } : e));
    expect(await refusal(zip(liar))).toMatch(DAMAGED);
    const huge = entries.map((e) => (e.name === 'word/document.xml' ? { ...e, size: 400_000_000 } : e));
    expect(await refusal(zip(huge))).toBe(
      'f has more in it than quail opens: its text parts unpack to over 200 MB. Ask the user for the part of it that matters, in a file of its own.',
    );
  });

  it('when its parts are too much only together', async () => {
    const sheet = `<worksheet><sheetData/>${' '.repeat(30_000_000)}</worksheet>`;
    const names = ['1', '2', '3', '4', '5', '6', '7'];
    const bytes = zip(
      officeEntries('xl/workbook.xml', 'spreadsheetml.sheet', {
        'xl/workbook.xml': `<workbook>${names.map((n) => `<sheet name="${n}" r:id="${n}"/>`).join('')}</workbook>`,
        'xl/_rels/workbook.xml.rels': relations(names.map((n) => [n, 'worksheet', 'sheet.xml'])),
        'xl/sheet.xml': sheet,
      }),
    );
    expect(await refusal(bytes)).toContain('over 200 MB');
  });

  it('when it has a password, or is of an old format', async () => {
    expect(await refusal(compound('EncryptedPackage'))).toBe(
      "f is protected with a password, so quail can't open it. Ask the user for a copy without a password.",
    );
    expect(await refusal(compound('WordDocument'))).toBe(
      "f is in the old format of Word, which quail can't read. Ask the user to open it in Word and save it as .docx.",
    );
    expect(await refusal(compound('Workbook'))).toContain('save it as .xlsx');
    expect(await refusal(compound('PowerPoint Document'))).toContain('save it as .pptx');
    const binary = officeEntries('xl/workbook.bin', 'X', { 'xl/workbook.bin': 'x' }).map((e) => ({
      ...e,
      data: String(e.data).replace(
        /ContentType="[^"]*X.main\+xml"/,
        'ContentType="application/vnd.ms-excel.sheet.binary.macroEnabled.main"',
      ),
    }));
    expect(await refusal(zip(binary))).toContain("is in Excel's binary format");
  });

  it('when it is over 50 MB', async () => {
    const TOO_LARGE =
      'f is 60.0 MB, and quail opens documents of up to 50 MB. Ask the user for the part of it that matters, in a file of its own.';
    expect(await refusal(Buffer.from('%PDF-1.7\n'), 60_000_000)).toBe(TOO_LARGE);
    // An Office file is known by the names at its end. In between is a hole, which takes no room on the disk.
    const path = join(tempDir('damaged'), 'f');
    const bytes = docx(para('hello'));
    writeFileSync(path, bytes);
    const file = openSync(path, 'r+');
    writeSync(file, bytes, 0, bytes.length, 60_000_000 - bytes.length);
    closeSync(file);
    const signal = new AbortController().signal;
    await expect(openDocument(path, { name: 'f', size: 60_000_000, signal })).rejects.toThrow(TOO_LARGE);
  });
});

describe('a file that is no document', () => {
  it.each([
    ['text', Buffer.from('hello\n')],
    ['text about PDFs', Buffer.from('A PDF starts with %PDF-1.7\n')],
    ['text that starts like a picture', Buffer.from('GIF89a is a format. BM is another.\n')],
    ['text that starts like a BMP', Buffer.from('BMW makes cars, and has done so for a long time.\n')],
    ['a zip', zip([{ name: 'a.txt', data: 'hello' }])],
    ['a damaged zip', zip([{ name: 'a.txt', data: 'hello' }]).subarray(0, 40)],
    [
      'a package of another kind',
      zip(officeEntries('3D/model.model', '3dmanufacturing', { '3D/model.model': '<x/>' })),
    ],
    ['an old container of another kind', compound('__properties_version1.0')],
    ['nothing', Buffer.alloc(0)],
  ])('is left to whoever reads text: %s', async (_, bytes) => {
    expect(await open(bytes)).toBeUndefined();
  });

  it('is left alone when it is a zip over 50 MB that is no Office file', async () => {
    expect(await open(zip([{ name: 'a.txt', data: 'hello' }]), 50_000_001)).toBeUndefined();
  });
});

it('a document with nothing in it has no lines, or says so for each of its sheets and slides', async () => {
  const lines = async (bytes: Buffer) => {
    const opened = await open(bytes);
    return opened && 'lines' in opened ? opened.lines : undefined;
  };
  expect(await lines(docx(''))).toEqual([]);
  expect(await lines(xlsx([]))).toEqual([]);
  expect(await lines(pptx([{ boxes: '' }]))).toEqual(['── slide 1 of 1 ──', '(This slide has no text.)']);
});
