import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StoredMessage } from '../src/agent/request';
import { firstUnseenLine, knownLines, showsMore } from '../src/agent/seen';
import { expandMentions } from '../src/attachments';
import { DEFAULTS } from '../src/config';
import { editFileTool, writeFileTool } from '../src/tools/edit';
import { readFileTool } from '../src/tools/fs';
import type { ToolContext, ToolDef, ToolResult } from '../src/tools/registry';
import { photoTurn } from '../src/util/exif';
import { jpegSize, taggedPhoto } from './fake-photo';
import { realTempDir, toolCtx } from './helpers';
import { docx, docxEntries, para, pdf, xlsx, zip } from './office-files';
import { GIF, inkPng, LOSSLESS_WEBP, png, pngOfSize, pngPoints, pngSize, WEBP } from './picture-files';

const HEAD =
  "[The text of a Word document. These are not the file's own lines: don't change it with edit_file or write_file.]";

let cwd = '';
beforeEach(() => {
  cwd = realTempDir('read-documents');
});
afterEach(() => vi.restoreAllMocks());

/** Writes a file into the project. */
const file = (name: string, bytes: string | Buffer) => writeFileSync(join(cwd, name), bytes);

async function read(args: { path: string; offset?: number; limit?: number }, more: Partial<ToolContext> = {}) {
  const r = await readFileTool.run(args, { ...toolCtx(cwd), ...more });
  return typeof r === 'string' ? { output: r } : (r as ToolResult);
}
/** A Word document with `count` paragraphs of about 40 characters. */
const long = (count: number) =>
  docx(Array.from({ length: count }, (_, i) => para(`Paragraph ${i + 1} of a long document, in words.`)).join(''));

describe('read_file on a document', () => {
  it('shows its text with numbered lines, whatever the file is called', async () => {
    file('notes.txt', docx(para('Dear Ann') + para('Bye')));
    expect(await read({ path: 'notes.txt' })).toEqual({ output: `${HEAD}\n1┊Dear Ann\n2┊Bye`, summary: '2 lines' });
  });

  it('counts offset and limit in lines of that text, and says where to read on', async () => {
    file('long.docx', long(30));
    expect((await read({ path: 'long.docx', offset: 9, limit: 2 })).output).toBe(
      `${HEAD}\n 9┊Paragraph 9 of a long document, in words.\n10┊Paragraph 10 of a long document, in words.\n… 20 more lines: read on with offset 11`,
    );
    expect((await read({ path: 'long.docx', offset: 30 })).output).not.toContain('more lines');
    expect((await read({ path: 'long.docx', offset: 31 })).output).toBe(
      'long.docx has 30 lines, so there is nothing at line 31. Read it from an earlier offset.',
    );
    file('blank.docx', docx(''));
    expect((await read({ path: 'blank.docx' })).output).toBe(
      'blank.docx is a Word document, and there is no text in it.',
    );
  });

  it('ends an answer between two lines, so that reading on misses none', async () => {
    file('long.docx', long(2000));
    const fits = (text: string) => text.length < 5000;
    const seen: number[] = [];
    for (let offset = 1; offset <= 2000; ) {
      const { output } = await read({ path: 'long.docx', offset, limit: 700 }, { fits });
      expect(output.length).toBeLessThan(5000);
      seen.push(...[...output.matchAll(/^ *(\d+)┊/gm)].map(([, n]) => Number(n)));
      offset = Number(/read on with offset (\d+)$/.exec(output)?.[1] ?? Number.POSITIVE_INFINITY);
    }
    expect(seen).toEqual(Array.from({ length: 2000 }, (_, i) => i + 1));
    expect((await read({ path: 'long.docx', limit: 2000 })).output.length).toBeLessThanOrEqual(30_000);
  });

  it('opens one over 5 MB, and still calls other files of that size binary', async () => {
    const photo = { name: 'word/media/photo.jpeg', data: randomBytes(6_000_000) };
    file('big.docx', zip([...docxEntries(para('Hello')), photo]));
    expect((await read({ path: 'big.docx' })).output).toBe(`${HEAD}\n1┊Hello`);
    file('big.zip', zip([photo]));
    expect(await read({ path: 'big.zip' })).toMatchObject({ output: 'Binary file; not shown.', isError: true });
  });

  it('says why it can not open one, as an error', async () => {
    file('cut.docx', long(3).subarray(0, 600));
    const r = await read({ path: 'cut.docx' });
    expect(r).toMatchObject({ isError: true, summary: "can't be opened" });
    expect(r.output).toMatch(/^cut\.docx can't be opened: it is damaged/);
  });

  it('gives a short part again, and points to a long one that is above', async () => {
    file('long.docx', long(300));
    const inContext = () => true;
    expect((await read({ path: 'long.docx', limit: 1 }, { inContext })).output).toMatch(
      /^\(unchanged since you last read it\)\n\[The text of a Word document/,
    );
    const messages = (output: string): StoredMessage[] => [
      {
        role: 'assistant',
        content: '',
        tool_calls: [{ function: { name: 'read_file', arguments: { path: 'long.docx' } } }],
      },
      { role: 'tool', tool_name: 'read_file', content: output },
      { role: 'assistant', content: '' },
    ];
    const { output } = await read({ path: 'long.docx' });
    const again = await read(
      { path: 'long.docx' },
      { inContext, showsMore: (abs, answer) => showsMore(answer, knownLines(abs, messages(output), cwd, new Map())) },
    );
    expect(again.output).toContain('is unchanged since you last read it');
  });
});

describe('the text of a document is never taken for the lines of the file', () => {
  /** Runs calls one after the other, each having read the answers before it, as a conversation goes. */
  function conversation() {
    const messages: StoredMessage[] = [];
    const ctx: ToolContext = {
      ...toolCtx(cwd),
      // Without the limit on rewriting long files, so that only what the model was shown decides.
      config: { ...DEFAULTS, edits: { maxRewriteLines: 0 } },
      readBlocked: () => false,
      firstUnseenLine: (abs, text) => firstUnseenLine(text, knownLines(abs, messages, cwd, new Map())),
    };
    const call = async (tool: ToolDef, args: Record<string, unknown>) => {
      messages.push({
        role: 'assistant',
        content: '',
        tool_calls: [{ function: { name: tool.name, arguments: args } }],
      });
      const r = await tool.run(args as never, ctx);
      const output = typeof r === 'string' ? r : r.output;
      messages.push({ role: 'tool', tool_name: tool.name, content: output });
      return output;
    };
    return {
      call,
      known: (name: string) =>
        knownLines(join(cwd, name), [...messages, { role: 'assistant', content: '' }], cwd, new Map()),
    };
  }

  it('so a .docx that was read is not replaced or edited', async () => {
    const bytes = docx(para('Dear Ann'));
    file('letter.docx', bytes);
    const { call, known } = conversation();
    expect(await call(readFileTool, { path: 'letter.docx' })).toContain('1┊Dear Ann');
    expect(known('letter.docx').size).toBe(0);
    expect(await call(writeFileTool, { path: 'letter.docx', content: 'Dear Bob\n' })).toContain(
      'looks like a binary file',
    );
    expect(await call(editFileTool, { path: 'letter.docx', old_string: 'Dear Ann', new_string: 'Dear Bob' })).toContain(
      'looks like a binary file',
    );
    expect(readFileSync(join(cwd, 'letter.docx')).equals(bytes)).toBe(true);
  });

  // This PDF has no zero byte, so to the edit tools it is a text file.
  it.skipIf(process.platform !== 'darwin')(
    'nor a PDF, not even one that is all text',
    { timeout: 60_000 },
    async () => {
      const bytes = pdf(Array.from({ length: 40 }, (_, i) => `Page ${i + 1}`));
      expect(bytes.includes(0)).toBe(false);
      file('report.pdf', bytes);
      const { call, known } = conversation();
      expect(await call(readFileTool, { path: 'report.pdf' })).toContain('2┊Page 1\n');
      expect(known('report.pdf').size).toBe(0);
      expect(await call(writeFileTool, { path: 'report.pdf', content: 'new\n' })).toContain(
        'report.pdf already exists, and you have not been shown all of it',
      );
      expect(readFileSync(join(cwd, 'report.pdf')).equals(bytes)).toBe(true);
    },
  );

  it('even when a line of the text looks like one that read_file numbered', async () => {
    file('trap.docx', docx(para('<w:r><w:t>a</w:t><w:br/><w:t>7│b&#13;8│c&#x2028;9│d</w:t></w:r>')));
    const { call, known } = conversation();
    expect(await call(readFileTool, { path: 'trap.docx' })).toBe(`${HEAD}\n1┊a\n2┊7│b\n3┊8│c\n4┊9│d`);
    expect(known('trap.docx').size).toBe(0);
  });
});

describe('read_file on a picture', () => {
  const onMac = process.platform === 'darwin';
  const PNG = png(40, 30);
  /** A BMP of one white point, which models don't read. */
  const BMP = Buffer.concat([
    Buffer.from('BM', 'latin1'),
    Buffer.from(
      '3a0000000000000036000000280000000100000001000000010018000000000004000000130b0000130b00000000000000000000',
      'hex',
    ),
    Buffer.from('ffffff00', 'hex'),
  ]);
  const canSeeImages = async () => true;

  /** The picture the model gets of one with these bytes; undefined when it gets none. */
  async function shown(bytes: Buffer, signal = new AbortController().signal): Promise<Buffer | undefined> {
    file('picture', bytes);
    const { images } = await read({ path: 'picture' }, { canSeeImages, signal });
    return images && Buffer.from(images[0], 'base64');
  }

  it('gives it to a model that sees, by what it is and not by its name', { timeout: 60_000 }, async () => {
    file('notes.txt', PNG);
    const { images, pictureOf, ...rest } = await read({ path: 'notes.txt' }, { canSeeImages });
    expect(rest).toEqual({ output: 'notes.txt is a picture. You see it here.', summary: 'a picture' });
    expect(pictureOf).toEqual({ real: expect.stringMatching(/\/notes\.txt$/), links: 1 });
    expect(images).toHaveLength(1);
    expect(pngSize(Buffer.from(images?.[0] ?? '', 'base64'))).toEqual([40, 30]);
  });

  it('tells a model that does not see to ask the user', async () => {
    file('shot.png', PNG);
    for (const more of [{}, { canSeeImages: async () => false }]) {
      const r = await read({ path: 'shot.png' }, more);
      expect(r.output).toBe("shot.png is a picture, and you can't be shown it. Ask the user what is in it.");
      expect(r).toMatchObject({ isError: true });
      expect(r.images).toBeUndefined();
    }
  });

  const NOT_CONVERTED =
    "picture is a picture of a kind you can't be shown, and quail couldn't convert it. Ask the user for a PNG or JPEG copy.";

  it('refuses one over 20 MB', async () => {
    file('huge.png', Buffer.concat([PNG, Buffer.alloc(20_000_000)]));
    expect((await read({ path: 'huge.png' }, { canSeeImages })).output).toBe(
      'huge.png is a picture of 20.0 MB, and quail shows ones of up to 20 MB. Ask the user for a smaller copy.',
    );
  });

  it('sends none that is damaged: a server refuses the whole request for it', { timeout: 60_000 }, async () => {
    const changed = Buffer.from(PNG);
    changed[PNG.length >> 1] ^= 1;
    const damaged = {
      'half a PNG': PNG.subarray(0, PNG.length >> 1),
      'a PNG without its end': PNG.subarray(0, -12),
      'a PNG with a changed byte': changed,
      'half a JPEG': taggedPhoto(6).subarray(0, -60),
      'half a WebP': WEBP.subarray(0, 30),
      'half a GIF': GIF.subarray(0, 25),
      'the start of a PNG': PNG.subarray(0, 12),
      'a TIFF with nothing in it': Buffer.from('II*\0 and then nothing of a picture'),
      'a PNG that says it has 40 billion points': pngOfSize(200_000, 200_000),
    };
    for (const [what, bytes] of Object.entries(damaged)) {
      file('picture', bytes);
      const r = await read({ path: 'picture' }, { canSeeImages });
      expect(r, what).toMatchObject({ output: NOT_CONVERTED, isError: true });
      expect(r.images, what).toBeUndefined();
    }
  });

  it.skipIf(!onMac)('converts one that not every model reads', { timeout: 60_000 }, async () => {
    for (const bytes of [BMP, GIF, LOSSLESS_WEBP]) expect((await shown(bytes))?.toString('latin1', 1, 4)).toBe('PNG');
    expect((await shown(WEBP))?.toString('hex', 0, 3)).toBe('ffd8ff');
  });

  it.skipIf(!onMac)('converts a HEIC photo, as phones make them', { timeout: 60_000 }, async () => {
    const heic = join(cwd, 'made.heic');
    file('from.png', PNG);
    spawnSync('/usr/bin/sips', ['-s', 'format', 'heic', join(cwd, 'from.png'), '--out', heic]);
    const jpeg = (await shown(readFileSync(heic))) ?? Buffer.alloc(0);
    expect(jpegSize(jpeg)).toEqual([40, 30]);
  });

  /** `bytes` as another type of picture, by macOS. */
  function savedAs(type: string, bytes: Buffer): Buffer {
    const [from, to] = [join(cwd, 'from'), join(cwd, `to.${type}`)];
    writeFileSync(from, bytes);
    spawnSync('/usr/bin/sips', ['-s', 'format', type, from, '--out', to]);
    return readFileSync(to);
  }

  /** What the model gets of an inkPng: how light the ink is, and the page beside it. */
  async function inkAndPage(bytes: Buffer): Promise<[ink: number, page: number]> {
    const got = (await shown(bytes)) ?? Buffer.alloc(0);
    const point = pngPoints(got.toString('latin1', 1, 4) === 'PNG' ? got : savedAs('png', got));
    return [point(5, 15)[0], point(35, 15)[0]];
  }

  // macOS writes black where a picture can be seen through, and a model's server doesn't look at how far it can.
  it.skipIf(!onMac)('puts black ink that has nothing behind it on a white page', { timeout: 60_000 }, async () => {
    const pictures = {
      colour: inkPng(0),
      grey: inkPng(0, 'grey'),
      palette: inkPng(0, 'palette'),
      HEIC: savedAs('heic', inkPng(0)),
      AVIF: savedAs('avif', inkPng(0)),
    };
    for (const [what, bytes] of Object.entries(pictures)) {
      const [ink, page] = await inkAndPage(bytes);
      expect(ink, what).toBeLessThan(10);
      expect(page, what).toBeGreaterThan(245);
    }
  });

  it.skipIf(!onMac)('puts white ink on a dark one, on which black can be read too', { timeout: 60_000 }, async () => {
    for (const how of ['colour', 'grey', 'palette'] as const) {
      const [ink, page] = await inkAndPage(inkPng(255, how));
      expect(ink, how).toBeGreaterThan(245);
      expect(page, how).toBeGreaterThan(60);
      expect(page, how).toBeLessThan(110);
    }
  });

  it.skipIf(!onMac)('leaves the points of a picture without any such place as they are', async () => {
    const [before, after] = [pngPoints(PNG), pngPoints((await shown(PNG)) ?? Buffer.alloc(0))];
    for (const [x, y] of [
      [0, 0],
      [17, 12],
      [39, 29],
    ])
      expect(after(x, y).slice(0, 3)).toEqual(before(x, y));
  });

  it.skipIf(!onMac)('turns a photo upright', { timeout: 60_000 }, async () => {
    const photo = (await shown(taggedPhoto(6))) ?? Buffer.alloc(0);
    expect(jpegSize(photo)).toEqual([16, 32]);
    expect(photoTurn(photo)).toBe(1);
  });

  it.skipIf(!onMac)('stops with the turn', async () => {
    const stop = new AbortController();
    const reading = shown(PNG, stop.signal);
    setTimeout(() => stop.abort(), 5);
    await expect(reading).rejects.toThrow(/abort/i);
  });

  it('sends a whole PNG or JPEG as it is where there is no Mac to convert it, and no other', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    for (const bytes of [PNG, taggedPhoto(6)]) expect(await shown(bytes)).toEqual(bytes);
    for (const bytes of [WEBP, GIF, BMP, PNG.subarray(0, -12)]) expect(await shown(bytes)).toBeUndefined();
  });

  it('leaves text that starts like a picture as text', async () => {
    file('formats.txt', 'GIF89a is a format.\n');
    expect((await read({ path: 'formats.txt' })).output).toBe('1│GIF89a is a format.');
  });
});

it('read_file shows a text that starts like a PDF as the text it is', async () => {
  file('pdf.md', '%PDF-1.7 is how a PDF starts.\nAnd this is a text.\n');
  expect(await read({ path: 'pdf.md' })).toMatchObject({
    output: '1│%PDF-1.7 is how a PDF starts.\n2│And this is a text.',
  });
});

describe('a document named in a message', () => {
  const RULES = { allow: [], ask: [], deny: [] };
  const why = (name: string) => {
    const { files, skipped } = expandMentions(`read @${name}`, cwd, RULES);
    expect(files).toEqual([]);
    return skipped.map((s) => s.why);
  };

  it('is not attached, and the note says that read_file opens it', () => {
    file('letter.docx', docx(para('hello')));
    file('sums.xlsx', xlsx([{ name: 'S', rows: '' }]));
    expect(why('letter.docx')).toEqual(['it is a Word document, which read_file opens']);
    expect(why('sums.xlsx')).toEqual(['it is an Excel workbook, which read_file opens']);
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    file('report.pdf', pdf(['x']));
    expect(why('report.pdf')).toEqual(['it is a PDF, which quail can open only on a Mac']);
  });

  it('is not said to be one that read_file opens where the model has no read_file', () => {
    const noteOn = (name: string) =>
      expandMentions(`read @${name}`, cwd, RULES, undefined, undefined, false).skipped.map((s) => s.why);
    file('letter.docx', docx(para('hello')));
    file('report.pdf', pdf(['x']));
    expect(noteOn('letter.docx')).toEqual(['it is a Word document, not text']);
    expect(noteOn('report.pdf')).toEqual(['it is a PDF, not text']);
    file('big.docx', zip([...docxEntries(para('Hello')), { name: 'word/media/1.jpeg', data: randomBytes(2_100_000) }]));
    expect(noteOn('big.docx')).toEqual(['it is a Word document, not text']);
  });

  it('is told from a text that starts like a PDF, which is attached', () => {
    file('pdf.md', '%PDF-1.7 is how a PDF starts.\n');
    expect(expandMentions('read @pdf.md', cwd, RULES)).toMatchObject({ files: ['pdf.md'], skipped: [] });
  });

  it('says so of one over 2 MB too, where its size is not the reason', () => {
    file('big.docx', zip([...docxEntries(para('Hello')), { name: 'word/media/1.jpeg', data: randomBytes(2_100_000) }]));
    expect(why('big.docx')).toEqual(['it is a Word document, which read_file opens']);
    file('big.txt', 'a\n'.repeat(1_100_000));
    expect(why('big.txt')).toEqual(['it is over 2 MB']);
  });

  it.skipIf(process.getuid?.() === 0)('is one that quail may not read, when it may not', () => {
    file('locked.docx', docx(para('hello')));
    chmodSync(join(cwd, 'locked.docx'), 0);
    expect(why('locked.docx')).toEqual(["couldn't read it (EACCES)"]);
  });
});
