import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { editFileTool, undoLast, writeFileTool } from '../src/tools/edit';
import type { ToolResult } from '../src/tools/registry';
import { tempDir, toolCtx } from './helpers';

/** A project holding a.txt with `text`, and calls on that file in a conversation of its own. */
function project(text: string) {
  const dir = tempDir('line-ends');
  const file = join(dir, 'a.txt');
  writeFileSync(file, text);
  const ctx = { ...toolCtx(dir), conversation: dir } as never;
  return {
    edit: async (args: Record<string, unknown>) =>
      (await editFileTool.run({ path: 'a.txt', ...args } as never, ctx)) as ToolResult,
    preview: async (args: Record<string, unknown>) =>
      (await editFileTool.preview?.({ path: 'a.txt', ...args } as never, ctx)) as string | undefined,
    write: async (args: Record<string, unknown>) =>
      (await writeFileTool.run({ path: 'a.txt', ...args } as never, ctx)) as ToolResult,
    undo: () => undoLast(dir),
    text: () => readFileSync(file, 'utf8'),
  };
}

describe('a file with both LF and CRLF lines (#320)', () => {
  it('edit_file adds LF lines to a mostly-LF file and leaves its CRLF line alone', async () => {
    const p = project('one\ntwo\r\nthree\nfour\n');
    await p.edit({ old_string: 'three', new_string: 'X\nY' });
    expect(p.text()).toBe('one\ntwo\r\nX\nY\nfour\n');
  });

  it('edit_file adds CRLF lines to a mostly-CRLF file and leaves its LF line alone', async () => {
    const p = project('one\r\ntwo\nthree\r\nfour\r\n');
    await p.edit({ old_string: 'three', new_string: 'X\nY' });
    expect(p.text()).toBe('one\r\ntwo\nX\r\nY\r\nfour\r\n');
  });

  it('counts a tie as LF', async () => {
    const p = project('one\r\ntwo\n');
    await p.edit({ old_string: 'two', new_string: 'X\nY' });
    expect(p.text()).toBe('one\r\nX\nY\n');
  });

  it('edit_file keeps the line ends of the unchanged lines around a change', async () => {
    const p = project('one\ntwo\r\nthree\nfour\r\nfive\nsix\n');
    await p.edit({ old_string: 'two\nthree\nfour\nfive', new_string: 'two\nTHREE\nnew\nfour\nfive' });
    expect(p.text()).toBe('one\ntwo\r\nTHREE\nnew\nfour\r\nfive\nsix\n');
  });

  it('edit_file keeps them when old_string matches only ignoring whitespace', async () => {
    const p = project('one\n  two\r\n  three\n  four\r\nfive\nsix\n');
    const r = await p.edit({ old_string: 'two\nthree\nfour', new_string: 'two\nTHREE\nfour' });
    expect(r.output).toContain('matched ignoring whitespace');
    expect(p.text()).toBe('one\n  two\r\n  THREE\n  four\r\nfive\nsix\n');
  });

  it.each([
    ['adding after it', 'a\nb\r\nd\ne\n', 'b', 'b\nc', 'a\nb\r\nc\nd\ne\n'],
    ['adding after it, with lines around', 'a\nb\r\nd\ne\n', 'a\nb', 'a\nb\nc', 'a\nb\r\nc\nd\ne\n'],
    ['adding after it, with its line end', 'a\nb\r\nd\ne\n', 'b\n', 'b\nc\n', 'a\nb\r\nc\nd\ne\n'],
    ['adding before it', 'a\nb\r\nd\ne\n', 'b', 'c\nb', 'a\nc\nb\r\nd\ne\n'],
    ['adding after it in a CRLF file', 'a\r\nb\nd\r\ne\r\n', 'b', 'b\nc', 'a\r\nb\nc\r\nd\r\ne\r\n'],
    ['adding after it, ignoring whitespace', 'a\n  b\r\nd\ne\n', 'b  ', 'b  \nc', 'a\n  b\r\n  c\nd\ne\n'],
    ['removing the line after it', 'a\nb\r\nd\ne\n', 'b\nd', 'b', 'a\nb\r\ne\n'],
    ['adding after it at the end of the file', 'a\nb\nc\r\nd', 'c\nd', 'c\nd\ne', 'a\nb\nc\r\nd\ne'],
    ['changing it', 'a\nb\r\nd\ne\n', 'b', 'B', 'a\nB\r\nd\ne\n'],
  ])('edit_file leaves the end of the odd line alone when %s', async (_, text, old_string, new_string, after) => {
    const p = project(text);
    await p.edit({ old_string, new_string });
    expect(p.text()).toBe(after);
  });

  it('replace_all keeps the odd line end of each copy', async () => {
    const p = project('b\nx\nb\r\ny\n\nb\nz\n');
    await p.edit({ old_string: 'b', new_string: 'b\nc', replace_all: true });
    expect(p.text()).toBe('b\nc\nx\nb\r\nc\ny\n\nb\nc\nz\n');
  });

  it('replace_all keeps copies that touch apart', async () => {
    const p = project('a\nb\r\nb\r\nc\nd\ne\n');
    await p.edit({ old_string: '\nb', new_string: '\nb\nx', replace_all: true });
    expect(p.text().replace(/\r/g, '')).toBe('a\nb\nx\nb\nx\nc\nd\ne\n');
    expect(p.text()).not.toMatch(/\r(?!\n)/);
  });

  it('replace_all finds the copies with either line end', async () => {
    const p = project('a\r\nb\nx\na\nb\nx\n');
    const r = await p.edit({ old_string: 'a\nb', new_string: 'c\nd', replace_all: true });
    expect(r.output).toContain('2 replacements');
    expect(p.text()).toBe('c\nd\nx\nc\nd\nx\n');
  });

  it('write_file writes a mostly-LF file with LF', async () => {
    const p = project('one\ntwo\r\nthree\n');
    await p.write({ content: 'one\ntwo\nTHREE\n' });
    expect(p.text()).toBe('one\ntwo\nTHREE\n');
  });

  it('write_file with append adds LF lines to a mostly-LF file', async () => {
    const p = project('one\ntwo\r\nthree');
    await p.write({ content: 'four\nfive\n', append: true });
    expect(p.text()).toBe('one\ntwo\r\nthree\nfour\nfive\n');
  });
});

describe('edit_file with a long old_string', () => {
  const block = (eol: string) => Array.from({ length: 1500 }, (_, i) => `  line ${i} (a.b)*`).join(eol);

  it.each([
    ['LF', '\n'],
    ['CRLF', '\r\n'],
  ])('replaces 1500 lines of a %s file, and previews it', async (_, eol) => {
    const p = project(`head${eol}${block(eol)}${eol}tail${eol}`);
    const change = { old_string: block('\n'), new_string: 'gone' };
    expect(await p.preview(change)).toContain('line 0 (a.b)*');
    const r = await p.edit(change);
    expect(r.isError).toBeFalsy();
    expect(p.text()).toBe(`head${eol}gone${eol}tail${eol}`);
  });
});

describe('edit_file on a file with carriage returns inside its lines', () => {
  it.each([
    ['around the change', 'a\rb\nc\nd\n', 'a\nb\nc', 'a\nb\nC', 'a\rb\nC\nd\n'],
    ['at the end of a changed line', 'a\rb\rc\n', 'a\nb\nc', 'a\nB\nc', 'a\rB\rc\n'],
    ['around an added line', 'a\rb\rc\nd\n', 'a\nb\nc', 'a\nb\nnew\nc', 'a\rb\rnew\nc\nd\n'],
    ['as its only line ends', 'a\rb\rc\r', 'b\nc', 'b\nnew\nc', 'a\rb\rnew\rc\r'],
    ['and CRLF lines', 'a\r\nb\rc\r\nd\r\n', 'b\nc\nd', 'b\nc\nnew\nd', 'a\r\nb\rc\r\nnew\r\nd\r\n'],
    ['when they are deleted', 'a\rb\nc\nd\n', 'a\nb\nc\n', '', 'd\n'],
  ])('finds the lines as read_file shows them, and keeps those %s', async (_, text, old_string, new_string, after) => {
    const p = project(text);
    expect((await p.edit({ old_string, new_string })).isError).toBeFalsy();
    expect(p.text()).toBe(after);
  });

  it('asks for more lines when two places look the same, and changes both with replace_all', async () => {
    const p = project('x\ry\n-\nx\ny\n');
    const change = { old_string: 'x\ny', new_string: 'x\nz' };
    expect((await p.edit(change)).output).toContain('old_string appears 2 times');
    await p.edit({ ...change, replace_all: true });
    expect(p.text()).toBe('x\rz\n-\nx\nz\n');
  });

  it('finds one that was sent with the carriage return in it', async () => {
    const p = project('x\ry\r\nz\r\nx\r\ny\r\n');
    await p.edit({ old_string: 'x\ry\nz', new_string: 'x\ry\nZ' });
    expect(p.text()).toBe('x\ry\r\nZ\r\nx\r\ny\r\n');
  });
});

describe('edit_file on a CRLF file', () => {
  it('can take a carriage return off a line', async () => {
    const p = project('a\nb\r\nc\n');
    await p.edit({ old_string: 'b\r', new_string: 'b' });
    expect(p.text()).toBe('a\nb\nc\n');
  });

  it.each([
    [
      'starts with a blank line',
      'top\r\n\r\nfoo  \r\nbar\r\nend\r\n',
      { old_string: '\nfoo\nbar', new_string: '\nfoo\nbaz' },
      'top\r\n\r\nfoo  \r\nbaz\r\nend\r\n',
    ],
    ['is the last line, and is deleted', 'top\r\nfoo\r\n  bar', { old_string: 'bar  ', new_string: '' }, 'top\r\nfoo'],
  ])(
    'leaves no stray carriage return when old_string matches ignoring whitespace and %s',
    async (_, text, change, after) => {
      const p = project(text);
      expect((await p.edit(change)).output).toContain('matched ignoring whitespace');
      expect(p.text()).toBe(after);
    },
  );

  it('replaces every copy at its own place when the lines before it end in CRLF', async () => {
    const p = project('a\r\nb\r\nx y\r\nc\nx y\r\nx y');
    await p.edit({ old_string: 'x y', new_string: 'z', replace_all: true });
    expect(p.text()).toBe('a\r\nb\r\nz\r\nc\nz\r\nz');
  });

  it('does not leave a stray carriage return when old_string starts with a line break', async () => {
    const p = project('a\r\nb\r\nc\r\n');
    await p.edit({ old_string: '\nb', new_string: '' });
    expect(p.text()).toBe('a\r\nc\r\n');
  });
});

describe('edit_file when old_string and new_string are the same (#320)', () => {
  it.each([
    ['one copy', 'one\ntwo\n', 'two'],
    ['two copies', 'two\ntwo\n', 'two'],
    ['a line that differs in trailing spaces', 'one\ntwo  \nthree\n', 'two\nthree'],
  ])('says nothing changed and has nothing to undo: %s', async (_, text, same) => {
    const p = project(text);
    const r = await p.edit({ old_string: same, new_string: same });
    expect(r.output).toMatch(/^Nothing changed in a\.txt/);
    expect(r.isError).toBe(true);
    expect(p.text()).toBe(text);
    expect(await p.undo()).toBeUndefined();
  });

  it('does not call a text already there when quail wrote it and it is gone again', async () => {
    const p = project('mode = 1\n');
    await p.edit({ old_string: 'mode = 1', new_string: 'mode = 2' });
    const same = { old_string: 'mode = 2', new_string: 'mode = 2' };
    expect((await p.edit(same)).output).toMatch(/^This change is already in a\.txt/);
    await p.undo();
    const undone = await p.edit(same);
    expect(undone.output).toMatch(/^Nothing changed in a\.txt/);
    expect(undone.isError).toBe(true);
    await p.edit({ old_string: 'mode = 1', new_string: 'mode = 3' });
    expect((await p.edit(same)).output).toMatch(/^Nothing changed in a\.txt/);
  });

  it('answers a second deletion in a file that the first one emptied', async () => {
    const p = project('one');
    await p.edit({ old_string: 'one', new_string: '' });
    expect((await p.edit({ old_string: ' ', new_string: '' })).output).toMatch(/^Nothing changed in a\.txt/);
  });

  it.each([
    ['the same content', 'one\ntwo\n', { content: 'one\ntwo\n' }],
    ['the same content with the other line end', 'one\r\ntwo\r\n', { content: 'one\ntwo\n' }],
    ['nothing appended', 'one\n', { content: '', append: true }],
  ])('write_file with %s leaves nothing to undo (#344)', async (_, text, args) => {
    const p = project(text);
    const r = await p.write(args);
    expect(r.isError).toBeFalsy();
    expect(r.output).toBe('a.txt already has exactly this content, so nothing changed.');
    // Quail web shows no chip for a file whose call ends this way.
    expect(r.summary).toBe('already applied');
    expect(p.text()).toBe(text);
    expect(await p.undo()).toBeUndefined();
  });

  it('says the same for a change that leaves the text as it was', async () => {
    const p = project('one\r\ntwo\r\n');
    const r = await p.edit({ old_string: 'one\ntwo', new_string: 'one\r\ntwo' });
    expect(r.output).toMatch(/^Nothing changed in a\.txt/);
    expect(await p.undo()).toBeUndefined();
  });

  it.each([
    ['spaces taken off the end', 'one\nrun_it()  \nthree\n', { old_string: 'run_it()  ', new_string: 'run_it()' }],
    [
      'tabs made spaces',
      'def f():\n\trun_it()\n\tstop_it()\n',
      { old_string: '\trun_it()\n\tstop_it()', new_string: '    run_it()\n    stop_it()' },
    ],
  ])('says a finished edit sent again is already there, not an error: %s', async (_, text, change) => {
    const p = project(text);
    expect((await p.edit(change)).output).toMatch(/^Edited a\.txt/);
    const done = p.text();
    const again = await p.edit(change);
    expect(again.isError).toBeFalsy();
    expect(again.output).toBe(
      "This change is already in a.txt (line 2). Don't send it again; continue with the next step.",
    );
    expect(p.text()).toBe(done);
  });
});
