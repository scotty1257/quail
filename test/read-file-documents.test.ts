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
import { realTempDir, toolCtx } from './helpers';
import { docx, docxEntries, para, pdf, xlsx, zip } from './office-files';

const HEAD =
  "[The text of a Word document. These are not the file's own lines: don't change it with edit_file or write_file.]";

let cwd = '';
beforeEach(() => {
  cwd = realTempDir('read-documents');
});
afterEach(() => vi.unstubAllEnvs());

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
      vi.stubEnv('QUAIL_OSASCRIPT_BIN', '/usr/bin/osascript');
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
  const PNG = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
    'base64',
  );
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

  it('gives it to a model that sees, by what it is and not by its name', async () => {
    file('notes.txt', PNG);
    expect(await read({ path: 'notes.txt' }, { canSeeImages })).toEqual({
      output: 'notes.txt is a picture. You see it here.',
      summary: 'a picture',
      images: [PNG.toString('base64')],
    });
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

  it('refuses one over 20 MB, and one it can not convert', async () => {
    file('huge.png', Buffer.concat([PNG, Buffer.alloc(20_000_000)]));
    expect((await read({ path: 'huge.png' }, { canSeeImages })).output).toBe(
      'huge.png is a picture of 20.0 MB, and quail shows ones of up to 20 MB. Ask the user for a smaller copy.',
    );
    file('broken.tiff', Buffer.from('II*\0 and then nothing of a picture'));
    expect((await read({ path: 'broken.tiff' }, { canSeeImages })).output).toBe(
      "broken.tiff is a picture of a kind you can't be shown, and quail couldn't convert it. Ask the user for a PNG or JPEG copy.",
    );
  });

  it.skipIf(process.platform !== 'darwin')('converts one that models do not read', { timeout: 60_000 }, async () => {
    file('shot.bmp', BMP);
    const { images } = await read({ path: 'shot.bmp' }, { canSeeImages });
    expect(images?.[0]).toMatch(/^iVBORw0KGgo/);
  });

  it('leaves text that starts like a picture as text', async () => {
    file('formats.txt', 'GIF89a is a format.\n');
    expect((await read({ path: 'formats.txt' })).output).toBe('1│GIF89a is a format.');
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
    vi.restoreAllMocks();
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
