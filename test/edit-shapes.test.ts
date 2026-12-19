import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { applyEdit, editFileTool, lazyPlaceholder, writeFileTool } from '../src/tools/edit';
import { parseArgs, type ToolResult, toOllamaTool } from '../src/tools/registry';
import { tempDir, toolCtx } from './helpers';

const edit = async (cwd: string, args: Record<string, unknown>) => {
  const parsed = parseArgs(editFileTool, args);
  if (!parsed.ok) throw new Error(parsed.error);
  return (await editFileTool.run(parsed.args as never, toolCtx(cwd) as never)) as ToolResult;
};

describe('edit_file for small models', () => {
  it('advertises one flat change: old_string and new_string required, no edits array', () => {
    const fn = toOllamaTool(editFileTool).function;
    const params = fn.parameters as { properties: Record<string, unknown>; required: string[] };
    expect(Object.keys(params.properties)).toEqual(['path', 'old_string', 'new_string', 'replace_all']);
    expect(params.required).toEqual(['path', 'old_string', 'new_string']);
    expect(fn.description).not.toMatch(/edits/);
  });

  it('still applies an edits array a model sends on its own', async () => {
    const d = tempDir('edits-only');
    writeFileSync(join(d, 'a.js'), 'const a = 1;\nconst b = 2;\n');
    const r = await edit(d, {
      path: 'a.js',
      edits: [
        { old_string: 'a = 1', new_string: 'a = 10' },
        { old_string: 'b = 2', new_string: 'b = 20' },
      ],
    });
    expect(r.isError).toBeFalsy();
    expect(readFileSync(join(d, 'a.js'), 'utf8')).toBe('const a = 10;\nconst b = 20;\n');
    const asText = await edit(d, {
      path: 'a.js',
      edits: JSON.stringify([{ old_string: 'b = 20', new_string: 'b = 2' }]),
    });
    expect(asText.isError).toBeFalsy();
    expect(readFileSync(join(d, 'a.js'), 'utf8')).toBe('const a = 10;\nconst b = 2;\n');
  });

  // nemotron in the live bench: a partial edits array next to a correct pair deleted a function body.
  it('refuses a call that sends both a top-level pair and an edits array, and changes nothing', async () => {
    const d = tempDir('both-shapes');
    const text = 'function total(xs) {\n  return 0;\n}\n';
    writeFileSync(join(d, 'a.js'), text);
    const r = await edit(d, {
      path: 'a.js',
      old_string: '  return 0;',
      new_string: '  return xs.reduce((s, x) => s + x, 0);',
      edits: [{ old_string: 'function total(xs) {\n  return 0;\n}', new_string: 'function total(xs) {' }],
    });
    expect(r.isError).toBe(true);
    expect(r.output).toBe(
      'Send one change per call: old_string and new_string. (edits was also given; nothing was changed.)',
    );
    expect(readFileSync(join(d, 'a.js'), 'utf8')).toBe(text);
  });

  it('asks for new_string instead of deleting the text when it is missing', async () => {
    const d = tempDir('no-new');
    writeFileSync(join(d, 'a.js'), 'const a = 1;\n');
    const r = await edit(d, { path: 'a.js', old_string: 'const a = 1;' });
    expect(r.isError).toBe(true);
    expect(r.output).toMatch(/new_string/);
    expect(readFileSync(join(d, 'a.js'), 'utf8')).toBe('const a = 1;\n');
  });

  it('says an edit that already took effect is already there, as a success', async () => {
    const d = tempDir('already');
    writeFileSync(join(d, 'a.js'), 'const x = 1;\nfunction mean(xs) {\n  return sum(xs) / xs.length - 1;\n}\n');
    const args = {
      path: 'a.js',
      old_string: 'function mean(xs) {\n  return sum(xs) / xs.length - 1;\n}',
      new_string: 'function mean(xs) {\n  return sum(xs) / xs.length;\n}',
    };
    expect((await edit(d, args)).output).toMatch(/^Edited a\.js/);
    const r = await edit(d, args);
    expect(r.isError).toBeFalsy();
    expect(r.output).toBe("This change is already in a.js (line 2). Don't send it again; continue with the next step.");
  });

  it('recognises an applied edit when only the indentation differs', async () => {
    const d = tempDir('already-ws');
    writeFileSync(join(d, 'a.py'), 'def mean(xs):\n    return total(xs) / (len(xs) - 1)\n');
    const args = {
      path: 'a.py',
      old_string: '    return total(xs) / (len(xs) - 1)',
      new_string: '    return total(xs) / len(xs)',
    };
    await edit(d, args);
    const r = await edit(d, {
      ...args,
      old_string: '  return total(xs) / (len(xs) - 1)',
      new_string: '  return total(xs) / len(xs)',
    });
    expect(r.isError).toBeFalsy();
    expect(r.output).toMatch(/already in a\.py \(line 2\)/);
  });

  it('does not call an edit applied because the same line exists elsewhere in the file (#249)', async () => {
    const d = tempDir('already-elsewhere');
    const before = 'class Dev:\n    DEBUG = True\n\nclass Prod:\n    DEBUG = False\n';
    writeFileSync(join(d, 'config.py'), before);
    const r = await edit(d, { path: 'config.py', old_string: '    DEBUG = false', new_string: '    DEBUG = True' });
    expect(r.isError).toBe(true);
    expect(r.output).toMatch(/old_string not found/);
    expect(readFileSync(join(d, 'config.py'), 'utf8')).toBe(before);
  });

  it('still reports old_string not found when new_string is not in the file either', async () => {
    const d = tempDir('not-found');
    writeFileSync(join(d, 'a.js'), 'const total = price * qty;\n');
    const r = await edit(d, { path: 'a.js', old_string: 'const sum = a + b;', new_string: 'const sum = a - b;' });
    expect(r.isError).toBe(true);
    expect(r.output).toMatch(/old_string not found/);
  });

  it('shows a short file whole and offers write_file when old_string is gone', async () => {
    // Live run: after one edit replaced `declare module 'x';`, nemotron and gpt-oss:20b sent that old text 8 more times.
    const d = tempDir('short-file');
    const text = "declare module 'x' {\n  export type Db = {\n    open(path: string): Db;\n}\n";
    writeFileSync(join(d, 'x.d.ts'), text);
    const r = await edit(d, { path: 'x.d.ts', old_string: "declare module 'x';", new_string: "declare module 'x' {}" });
    expect(r.isError).toBe(true);
    expect(r.output).toContain(
      "The whole file is:\n    1  declare module 'x' {\n    2    export type Db = {\n    3      open(path: string): Db;\n    4  }\n",
    );
    expect(r.output).toMatch(/replace it all with write_file/);
  });

  it('shows only the closest lines of a long file, without offering write_file', async () => {
    const d = tempDir('long-file');
    const lines = Array.from({ length: 40 }, (_, i) => `const v${i} = ${i};`);
    writeFileSync(join(d, 'a.js'), `${lines.join('\n')}\n`);
    const r = await edit(d, { path: 'a.js', old_string: 'const v20 = 200;', new_string: 'const v20 = 2000;' });
    expect(r.output).toMatch(/closest text in the file is:\n[\s\S]*21 {2}const v20 = 20;/);
    expect(r.output).not.toMatch(/write_file/);
  });

  it("points an edit_file call that sends content (write_file's shape) to write_file", async () => {
    const d = tempDir('content-shape');
    writeFileSync(join(d, 'a.js'), 'old\n');
    const r = await edit(d, { path: 'a.js', content: 'new\n' });
    expect(r.isError).toBe(true);
    expect(r.output).toMatch(/edit_file has no content argument\. To replace the whole file, call write_file/);
    expect(readFileSync(join(d, 'a.js'), 'utf8')).toBe('old\n');
  });

  it('does not call a short new_string that occurs by chance an applied edit', async () => {
    const d = tempDir('chance');
    writeFileSync(join(d, 'a.js'), 'const a = 2;\n');
    const r = await edit(d, { path: 'a.js', old_string: 'b = 1', new_string: '2' });
    expect(r.isError).toBe(true);
  });

  // #73: "".split('\n') is one empty line, so the indentation-blind path re-indented a blank line into the file.
  it('deletes lines through an indentation-blind match without leaving a whitespace-only line', async () => {
    const d = tempDir('fuzzy-delete');
    writeFileSync(join(d, 'a.py'), 'a\n    foo();\n    bar();\nz\n');
    const r = await edit(d, { path: 'a.py', old_string: 'foo();\nbar();', new_string: '' });
    expect(r.isError).toBeFalsy();
    expect(readFileSync(join(d, 'a.py'), 'utf8')).toBe('a\nz\n');
  });

  // #186: a blank line in new_string was re-indented like the others, leaving a line of spaces the model can't see.
  it('keeps a blank line in new_string empty when the match ignored indentation', async () => {
    const d = tempDir('fuzzy-blank');
    writeFileSync(join(d, 'a.js'), 'function a() {\n    if (x) {\n        foo();\n    }\n}\n');
    const r = await edit(d, {
      path: 'a.js',
      old_string: 'if (x) {\n    foo();\n}',
      new_string: 'if (x) {\n    foo();\n\n    bar();\n}',
    });
    expect(r.output).toContain('matched ignoring whitespace');
    expect(readFileSync(join(d, 'a.js'), 'utf8')).toBe(
      'function a() {\n    if (x) {\n        foo();\n\n        bar();\n    }\n}\n',
    );
  });

  it.each([
    ['tabs', 'a\n\tfoo();\nz\n', '', 'a\n\tfoo();\n\n\tbar();\nz\n'],
    ['a CRLF file', 'a\r\n  foo();\r\nz\r\n', '', 'a\r\n  foo();\r\n\r\n  bar();\r\nz\r\n'],
    ['a line of spaces the model wrote', 'a\n  foo();\nz\n', '   ', 'a\n  foo();\n\n  bar();\nz\n'],
  ])('writes no whitespace-only line with %s', (_name, text, blank, expected) => {
    // The trailing spaces keep old_string from matching exactly, so the indentation-blind match takes over.
    const r = applyEdit(text, 'foo();  ', `foo();\n${blank}\nbar();`);
    expect(r).toMatchObject({ ok: true, fuzzy: true });
    expect(r.ok && r.result).toBe(expected);
  });

  // A form feed (a page break in C and Python sources) or a no-break space is content, not indentation.
  it.each([
    ['a form feed', '\f'],
    ['a no-break space', '\u00a0'],
  ])('keeps a line that holds only %s', (_name, char) => {
    const r = applyEdit('a\n  foo();\nz\n', 'foo();  ', `foo();\n${char}\nbar();`);
    expect(r).toMatchObject({ ok: true, fuzzy: true });
    expect(r.ok && r.result).toBe(`a\n  foo();\n  ${char}\n  bar();\nz\n`);
  });

  // #72: a real comment that starts with "Keep" or "existing" is not an elided placeholder.
  it.each([
    '# Keep the code path simple: one branch.',
    '// existing callers pass a file name',
    '// Keep this file small',
    '# remaining work: none, the code is done',
    '// (unchanged)',
  ])('accepts an ordinary comment %s', async (line) => {
    const d = tempDir('comment-ok');
    writeFileSync(join(d, 'x.py'), 'x = 1\n');
    const r = await edit(d, { path: 'x.py', old_string: 'x = 1', new_string: `x = 1\n${line}` });
    expect(r.isError).toBeFalsy();
    expect(readFileSync(join(d, 'x.py'), 'utf8')).toBe(`x = 1\n${line}\n`);
  });

  it.each([
    '// ... existing code ...',
    '// rest of the code',
    '# keep existing code',
    '/* remaining methods unchanged */',
    '// rest of implementation',
    '// existing code here',
    '# ... rest of file ...',
    '...',
  ])('still refuses the elided placeholder %s', async (line) => {
    const d = tempDir('comment-refused');
    writeFileSync(join(d, 'x.py'), 'x = 1\n');
    const r = await edit(d, { path: 'x.py', old_string: 'x = 1', new_string: `x = 1\n${line}` });
    expect(r.isError).toBe(true);
    expect(r.output).toMatch(/placeholder/);
    expect(readFileSync(join(d, 'x.py'), 'utf8')).toBe('x = 1\n');
  });

  // #71: the model writes \n, so inserted lines must take the file's CRLF or the file ends up mixed.
  it('inserts CRLF lines into a CRLF file on the exact path', async () => {
    const d = tempDir('crlf-exact');
    writeFileSync(join(d, 'a.txt'), 'a\r\nb\r\nc\r\n');
    const r = await edit(d, { path: 'a.txt', old_string: 'b', new_string: 'X\nY' });
    expect(r.isError).toBeFalsy();
    expect(readFileSync(join(d, 'a.txt'), 'utf8')).toBe('a\r\nX\r\nY\r\nc\r\n');
  });

  it('inserts CRLF lines into a CRLF file on the indentation-blind path', async () => {
    const d = tempDir('crlf-fuzzy');
    writeFileSync(join(d, 'a.py'), 'a\r\n  b\r\n  c\r\nd\r\n');
    const r = await edit(d, { path: 'a.py', old_string: 'b\nc', new_string: 'X\nY' });
    expect(r.isError).toBeFalsy();
    expect(readFileSync(join(d, 'a.py'), 'utf8')).toBe('a\r\n  X\r\n  Y\r\nd\r\n');
  });

  it('does not double the CR when old_string and new_string already use CRLF', async () => {
    const d = tempDir('crlf-given');
    writeFileSync(join(d, 'a.txt'), 'a\r\nb\r\nc\r\n');
    const r = await edit(d, { path: 'a.txt', old_string: 'b\r\nc', new_string: 'X\r\nY' });
    expect(r.isError).toBeFalsy();
    expect(readFileSync(join(d, 'a.txt'), 'utf8')).toBe('a\r\nX\r\nY\r\n');
  });

  it('keeps LF lines in an LF file', async () => {
    const d = tempDir('lf-edit');
    writeFileSync(join(d, 'a.txt'), 'a\nb\n');
    const r = await edit(d, { path: 'a.txt', old_string: 'b', new_string: 'X\nY' });
    expect(r.isError).toBeFalsy();
    expect(readFileSync(join(d, 'a.txt'), 'utf8')).toBe('a\nX\nY\n');
  });

  it('keeps the BOM and CRLF together in a BOM file', async () => {
    const d = tempDir('crlf-bom');
    const BOM = Buffer.from([0xef, 0xbb, 0xbf]);
    writeFileSync(join(d, 'a.txt'), Buffer.concat([BOM, Buffer.from('a\r\nb\r\n')]));
    const r = await edit(d, { path: 'a.txt', old_string: 'b', new_string: 'X\nY' });
    expect(r.isError).toBeFalsy();
    const want = Buffer.concat([BOM, Buffer.from('a\r\nX\r\nY\r\n')]);
    expect(readFileSync(join(d, 'a.txt')).equals(want)).toBe(true);
  });

  describe('write_file line endings', () => {
    const write = async (cwd: string, args: Record<string, unknown>) => {
      const parsed = parseArgs(writeFileTool, args);
      if (!parsed.ok) throw new Error(parsed.error);
      return (await writeFileTool.run(parsed.args as never, toolCtx(cwd) as never)) as ToolResult;
    };

    it('writes CRLF over an existing CRLF file', async () => {
      const d = tempDir('write-crlf');
      writeFileSync(join(d, 'a.txt'), 'a\r\nb\r\n');
      const r = await write(d, { path: 'a.txt', content: 'a\nb\nc\n' });
      expect(r.isError).toBeFalsy();
      expect(readFileSync(join(d, 'a.txt'), 'utf8')).toBe('a\r\nb\r\nc\r\n');
    });

    it('writes a new file exactly as given', async () => {
      const d = tempDir('write-new');
      const r = await write(d, { path: 'new.txt', content: 'a\nb\n' });
      expect(r.isError).toBeFalsy();
      expect(readFileSync(join(d, 'new.txt'), 'utf8')).toBe('a\nb\n');
    });

    it("counts a new file's lines as its diff does, so its chip agrees with the Changes pane", async () => {
      const d = tempDir('write-count');
      // A file ending in a newline has as many lines as newlines; one without counts its last line too.
      expect((await write(d, { path: 'a.txt', content: 'a\nb\n' })).summary).toBe('created, 2 lines');
      expect((await write(d, { path: 'b.txt', content: 'a\nb' })).summary).toBe('created, 2 lines');
      expect((await write(d, { path: 'c.txt', content: 'one\n' })).summary).toBe('created, 1 line');
    });

    it('keeps LF over an existing LF file', async () => {
      const d = tempDir('write-lf');
      writeFileSync(join(d, 'a.txt'), 'a\nb\n');
      const r = await write(d, { path: 'a.txt', content: 'a\nc\n' });
      expect(r.isError).toBeFalsy();
      expect(readFileSync(join(d, 'a.txt'), 'utf8')).toBe('a\nc\n');
    });
  });
});

describe('placeholder and CRLF edges', () => {
  it('refuses a long elision comment that starts with dots, and "rest of the file"', () => {
    expect(lazyPlaceholder('x = 1\n// ... rest of the existing implementation stays the same ...')).toBeDefined();
    expect(lazyPlaceholder('x = 1\n// rest of the file')).toBeDefined();
    expect(lazyPlaceholder('x = 1\n// Keep this file small')).toBeUndefined();
  });
  it('adds no stray \\r when a fuzzy edit replaces the last line of a CRLF file with no final newline', () => {
    const r = applyEdit('a\r\n  b\r\n  c', 'b\nc', 'X\nY', false);
    expect(r.ok && r.result).toBe('a\r\n  X\r\n  Y');
  });
});
