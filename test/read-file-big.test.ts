import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { expandMentions } from '../src/attachments';
import { editFileTool } from '../src/tools/edit';
import { grepTool, readFileTool } from '../src/tools/fs';
import { tempDir, toolCtx } from './helpers';

const cwd = tempDir('read-big');
const read = async (args: { path: string; offset?: number; limit?: number }, signal = new AbortController().signal) => {
  const r = await readFileTool.run(args, { ...toolCtx(cwd), signal });
  return typeof r === 'string' ? { output: r } : r;
};
/** Writes a file and gives back its name. */
const file = (name: string, content: string | Buffer) => {
  writeFileSync(join(cwd, name), content);
  return name;
};
/** `count` numbered lines, 25 bytes each with an accent and an emoji, so characters fall across the pieces read. */
const numbered = (count: number) =>
  Array.from({ length: count }, (_, i) => `ligne né 🐦 ${String(i + 1).padStart(9, '0')}`).join('\n');

describe('read_file on a file over 5 MB', () => {
  const big = file('big.log', `${numbered(250_000)}\n`);

  it('reads the lines asked for, and says how to read on', async () => {
    const r = await read({ path: big, offset: 200_000, limit: 2 });
    expect(r.isError).toBeUndefined();
    expect(r.output).toBe(
      '200000│ligne né 🐦 000200000\n200001│ligne né 🐦 000200001\n… more lines follow: read on with offset 200002, or use grep to find a place in this file (6.3 MB)',
    );
  });

  it('starts at the top without an offset, and stops before the output would be cut in the middle', async () => {
    const all = await read({ path: big });
    expect(all.output).toMatch(/^ +1│ligne né 🐦 000000001\n/);
    expect(all.output).toContain('read on with offset 401,');
    const many = await read({ path: big, limit: 100_000 });
    expect(many.output.length).toBeLessThanOrEqual(30_000);
    expect(many.output).not.toContain('characters omitted');
    const last = Number(many.output.match(/(\d+)│[^\n]*\n…/)?.[1]);
    expect(many.output).toContain(`read on with offset ${last + 1},`);
  });

  it('knows the end of the file', async () => {
    const end = await read({ path: big, offset: 249_999 });
    expect(end.output).toBe('249999│ligne né 🐦 000249999\n250000│ligne né 🐦 000250000');
    expect((await read({ path: big, offset: 250_001 })).output).toContain(
      'big.log has 250000 lines, so there is nothing at line 250001',
    );
    const unended = file('unended.log', numbered(250_000));
    expect((await read({ path: unended, offset: 250_000 })).output).toBe('250000│ligne né 🐦 000250000');
  });

  it('cuts a line too long to show, and does not hold the whole of it', async () => {
    const r = await read({ path: file('one-line.json', `[${'1234567,'.repeat(800_000)}0]`) });
    expect(r.output.length).toBeLessThanOrEqual(30_000);
    expect(r.output).toMatch(/^1│\[1234567,/);
    expect(r.output).toContain(
      '[the rest of this line is left out: use grep with a pattern that matches the part you need]',
    );
  });

  it('still says a binary file is one, and stops when the turn is stopped', async () => {
    const bytes = Buffer.alloc(6_000_000, 'ab\n');
    bytes[1000] = 0;
    expect(await read({ path: file('big.bin', bytes) })).toMatchObject({ isError: true, summary: 'binary' });
    await expect(read({ path: big, offset: 200_000 }, AbortSignal.abort())).rejects.toThrow(/abort/i);
  });
});

describe('text that is not plain UTF-8', () => {
  const text = 'hello wörld\nsecond 🐦\n';
  const le = Buffer.from(`\uFEFF${text}`, 'utf16le');
  const files = [file('le.txt', le), file('be.txt', Buffer.from(le).swap16()), file('bom.txt', `\uFEFF${text}`)];

  it.each(files)('%s: a byte-order mark says how to read it, and is not shown', async (path) => {
    expect((await read({ path })).output).toBe('1│hello wörld\n2│second 🐦');
    const { text: sent } = expandMentions(`see @${path}`, cwd, { allow: [], deny: [], ask: [] });
    expect(sent).toContain(`<file path="${path}">\n${text}\n</file>`);
  });

  it.each(files)('%s: grep without ripgrep finds its text, as ripgrep does', async (path) => {
    vi.stubEnv('PATH', '/nonexistent');
    const r = await grepTool.run({ pattern: '^hello wörld', path }, toolCtx(cwd));
    vi.unstubAllEnvs();
    expect(typeof r === 'string' ? r : r.output).toContain(`${path}:1:hello wörld`);
  });

  it('is left alone by edit_file, which says what the file is', async () => {
    const r = await editFileTool.run({ path: 'le.txt', old_string: 'second', new_string: 'third' }, toolCtx(cwd));
    expect(r).toMatchObject({ isError: true, output: expect.stringContaining('le.txt is UTF-16 text') });
    expect(readFileSync(join(cwd, 'le.txt')).equals(le)).toBe(true);
  });

  it('reads a big UTF-16 file in parts too', async () => {
    const path = file('big16.txt', Buffer.from(`\uFEFF${numbered(150_000)}`, 'utf16le'));
    expect((await read({ path, offset: 150_000 })).output).toBe('150000│ligne né 🐦 000150000');
  });

  it('is still binary without one', async () => {
    const path = file('plain16.txt', Buffer.from(text, 'utf16le'));
    expect(await read({ path })).toMatchObject({ isError: true, summary: 'binary' });
  });
});
