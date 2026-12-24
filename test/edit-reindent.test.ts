import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { editFileTool } from '../src/tools/edit';
import type { ToolResult } from '../src/tools/registry';
import { tempDir, toolCtx } from './helpers';

const edit = (cwd: string, args: Record<string, string>) =>
  editFileTool.run(args as never, toolCtx(cwd) as never) as Promise<{ output: string }>;

describe('edit_file indentation when old_string is sent with different whitespace (#253)', () => {
  it('writes every level of the replacement with the file tabs', async () => {
    const d = tempDir('tabs');
    writeFileSync(join(d, 'a.py'), 'def f(x):\n\tif x:\n\t\ta()\n\t\tb()\n');
    await edit(d, {
      path: 'a.py',
      old_string: '    if x:\n        a()',
      new_string: '    if x:\n        a()\n        c()',
    });
    expect(readFileSync(join(d, 'a.py'), 'utf8')).toBe('def f(x):\n\tif x:\n\t\ta()\n\t\tc()\n\t\tb()\n');
    expect(() =>
      execFileSync('python3', ['-I', '-c', 'import ast,sys; ast.parse(open(sys.argv[1]).read())', join(d, 'a.py')], {
        stdio: 'pipe',
      }),
    ).not.toThrow();
  });

  it('turns a deeper block and a dedent into tabs too', async () => {
    const d = tempDir('tabs-deep');
    writeFileSync(join(d, 'a.py'), 'class A:\n\tdef f(self, x):\n\t\treturn x\n');
    await edit(d, {
      path: 'a.py',
      old_string: '  def f(self, x):\n    return x',
      new_string: '  def f(self, x):\n    if x:\n      return 1\n    return x\n  def g(self):\n    pass',
    });
    expect(readFileSync(join(d, 'a.py'), 'utf8')).toBe(
      'class A:\n\tdef f(self, x):\n\t\tif x:\n\t\t\treturn 1\n\t\treturn x\n\tdef g(self):\n\t\tpass\n',
    );
  });

  it('leaves a space-indented file as the model wrote it', async () => {
    const d = tempDir('spaces');
    writeFileSync(join(d, 'a.py'), 'def f(x):\n    if x:\n        a()\n');
    await edit(d, { path: 'a.py', old_string: '  if x:\n      a()', new_string: '  if x:\n      a()\n      c()' });
    expect(readFileSync(join(d, 'a.py'), 'utf8')).toBe('def f(x):\n    if x:\n        a()\n        c()\n');
  });

  it('leaves the spaces inside a Go raw string alone', async () => {
    const d = tempDir('go-raw');
    writeFileSync(join(d, 'a.go'), 'func f() {\n\tx := 1\n}\n');
    await edit(d, {
      path: 'a.go',
      old_string: '    x := 1',
      new_string: '    x := 1\n    s := `\n          keep   me\n    `\n    y := 2',
    });
    expect(readFileSync(join(d, 'a.go'), 'utf8')).toBe(
      'func f() {\n\tx := 1\n\ts := `\n          keep   me\n    `\n\ty := 2\n}\n',
    );
  });

  it('leaves a heredoc body alone', async () => {
    const d = tempDir('heredoc');
    writeFileSync(join(d, 'Makefile'), 'all:\n\techo hi\n');
    await edit(d, {
      path: 'Makefile',
      old_string: '    echo hi',
      new_string: '    cat <<EOF\n      indented   text\nEOF\n    echo done',
    });
    expect(readFileSync(join(d, 'Makefile'), 'utf8')).toBe(
      'all:\n\tcat <<EOF\n      indented   text\nEOF\n\techo done\n',
    );
  });

  it('converts nothing when an indent is not a whole number of steps', async () => {
    const d = tempDir('ragged');
    writeFileSync(join(d, 'a.rb'), 'def f\n\tx = 1\nend\n');
    await edit(d, { path: 'a.rb', old_string: '    x = 1', new_string: '    x = 1\n        if x\n          y = 2' });
    expect(readFileSync(join(d, 'a.rb'), 'utf8')).toBe('def f\n\tx = 1\n\t    if x\n\t      y = 2\nend\n');
  });

  it.each([
    ['a Go shift', 'a.go', 'x := 1 << shift'],
    ['C++ stream output', 'a.cpp', 'std::cout << x;'],
  ])('does not read %s as a heredoc', async (_name, file, code) => {
    const d = tempDir('shift');
    writeFileSync(join(d, file), 'void f() {\n\told();\n}\n');
    await edit(d, {
      path: file,
      old_string: '    old();',
      new_string: `    ${code}\n    if (x) {\n        y();\n    }`,
    });
    expect(readFileSync(join(d, file), 'utf8')).toBe(`void f() {\n\t${code}\n\tif (x) {\n\t\ty();\n\t}\n}\n`);
  });

  it('falls back to the first-line swap when a backtick is left open', async () => {
    const d = tempDir('lone-backtick');
    writeFileSync(join(d, 'a.go'), 'func f() {\n\tx := 1\n}\n');
    await edit(d, {
      path: 'a.go',
      old_string: '    x := 1',
      new_string: '    // the ` char\n    s := `\n      raw\n    `\n    z()',
    });
    expect(readFileSync(join(d, 'a.go'), 'utf8')).toBe(
      'func f() {\n\t// the ` char\n\ts := `\n\t  raw\n\t`\n\tz()\n}\n',
    );
  });
});

describe('edit_file indentation when old_string lost some of its own (#364)', () => {
  const change = async (text: string, old_string: string, new_string: string) => {
    const d = tempDir('uneven');
    writeFileSync(join(d, 'a.py'), text);
    const r = (await edit(d, { path: 'a.py', old_string, new_string })) as { output: string; isError?: boolean };
    return { ...r, text: readFileSync(join(d, 'a.py'), 'utf8') };
  };

  it('keeps the real indents when only the first line lost its indent', async () => {
    const r = await change(
      'def f(x):\n    if x:   \n        a = 1\n        b = 2\n    return a\n',
      'if x:\n        a = 1\n        b = 2',
      'if x:\n        a = 1\n        b = 3\n    c = 4',
    );
    expect(r.output).toContain('matched ignoring whitespace');
    expect(r.text).toBe('def f(x):\n    if x:   \n        a = 1\n        b = 3\n    c = 4\n    return a\n');
  });

  it('gives a new line the indent of the first one when it was sent with the same', async () => {
    const r = await change(
      'def f(x):\n    if x:   \n        a = 1\n    return a\n',
      'if x:\n        a = 1',
      'if x:\n        a = 1\nelse:\n        a = 2',
    );
    expect(r.text).toBe('def f(x):\n    if x:   \n        a = 1\n    else:\n        a = 2\n    return a\n');
  });

  it('keeps a dedented method in its class when old_string starts with a blank line', async () => {
    const r = await change(
      'class A:\n    x = 1\n\n    def f(self):  \n        return 1\n',
      '\ndef f(self):\n    return 1',
      '\ndef f(self):\n    return 2',
    );
    expect(r.text).toBe('class A:\n    x = 1\n\n    def f(self):  \n        return 2\n');
  });

  it('moves a line that ends the block with the rest of an evenly dedented one', async () => {
    const r = await change(
      'class A:\n    def f(self):\n        a()  \n        return 1\n',
      '    a()\n    return 1',
      '    a()\n    return 2\n\ndef g(self):\n    return 3',
    );
    expect(r.text).toBe(
      'class A:\n    def f(self):\n        a()  \n        return 2\n\n    def g(self):\n        return 3\n',
    );
  });

  it('gives a changed line the indent of the one it replaces when every indent was lost', async () => {
    const r = await change(
      'def f(x):\n    if x:\n        a = 1\n        b = 2\n    return a\n',
      'if x:\na = 1\nb = 2\nreturn a',
      'if x:\na = 1\nb = 3\nreturn a',
    );
    expect(r.text).toBe('def f(x):\n    if x:\n        a = 1\n        b = 3\n    return a\n');
  });

  it('does not take a line that moved up for a change to the line that was there', async () => {
    const text = 'def f(x):\n    if x:\n        a = 1\n    b = 2\n    return a\n';
    const r = await change(text, 'a = 1\nb = 2\nreturn a', 'b = 2\nreturn a\nc = 3');
    expect(r.isError).toBe(true);
    expect(r.text).toBe(text);
  });

  it('refuses, and shows the lines, when a new line could go at more than one indent', async () => {
    const text = 'def f(x):\n    if x:\n        a = 1\n    return a\n';
    const r = await change(text, 'if x:\na = 1\nreturn a', 'if x:\na = 1\nb = 2\nreturn a');
    expect(r.isError).toBe(true);
    expect(r.output).toMatch(/^old_string matches only when ignoring whitespace/);
    expect(r.output).toContain('3          a = 1');
    expect(r.text).toBe(text);
  });

  it.each([
    ['its indents', 'def f(x):\na = 8', 'def f(x):\n    a = 9', 'def f(x):\n    a = 9\n    b = 2\n    return a\n'],
    [
      'one of its indents',
      'def f(x):\n    a = 8\nb = 2',
      'def f(x):\n    a = 8\n    b = 3',
      'def f(x):\n    a = 8\n    b = 3\n    return a\n',
    ],
  ])('takes new_string as it stands when only old_string lost %s', async (_, old_string, new_string, want) => {
    const r = await change('def f(x):\n    a = 8\n    b = 2\n    return a\n', old_string, new_string);
    expect(r.text).toBe(want);
  });

  it('keeps the line after a removed one in its own block when only old_string was dedented', async () => {
    const r = await change(
      'if x:\n    if y:\n        a = 8\n        b = 1\n    c = 2  \n',
      '    b = 1\nc = 2',
      '    c = 3',
    );
    expect(r.isError).toBe(true);
    const kept = await change(
      'if x:\n    if y:\n        a = 8\n        b = 1\n    c = 2  \n',
      '    b = 1\nc = 2',
      '    c = 2',
    );
    expect(kept.text).toBe('if x:\n    if y:\n        a = 8\n    c = 2\n');
  });

  it('keeps lines after a loop out of it when only old_string lost its indent', async () => {
    const loop = 'def f(x):\n    t = 0\n    while x:\n        t += x\n        x -= 1\n\n';
    const r = await change(`${loop}    return t\n`, '\nreturn t', '\n    print(t)\n    return t');
    expect(r.text).toBe(`${loop}    print(t)\n    return t\n`);
  });

  it('writes tabs at both levels for a model that indents with two spaces', async () => {
    const r = await change(
      'while a:\n\tif b:\n\t\tc = 1\nd = 8\n',
      '    c = 1\nd = 8',
      '    if w:\n      c = 1\nd = 8',
    );
    expect(r.text).toBe('while a:\n\tif b:\n\t\tif w:\n\t\t\tc = 1\nd = 8\n');
  });

  it('refuses a dedent to an indent the file does not have', async () => {
    const text = 'while a:\n    b = 1\n    c = 7\n';
    const r = await change(text, '  b = 1\n  c = 7', '  b = 1\n  c = 7\nd = 3');
    expect(r.isError).toBe(true);
    expect(r.output).toMatch(/^old_string matches only when ignoring whitespace/);
    expect(r.text).toBe(text);
  });

  // old_string is in the file as it was sent, but only from the first word of a line on.
  it.each([
    ['one line', 'a = 8', '    a = 9', '    a = 9\n    b = 2\n'],
    ['a line and one more', 'a = 8', '    a = 8\n    c = 1', '    a = 8\n    c = 1\n    b = 2\n'],
    ['the first of two lines', 'a = 8\n    b = 2', '    a = 9\n    b = 2', '    a = 9\n    b = 2\n'],
    ['part of the indent', '  a = 8', '    a = 9', '    a = 9\n    b = 2\n'],
    ['the first line removed', 'a = 8\n    b = 2', '    b = 2', '    b = 2\n'],
    ['a line put in a block', 'a = 8', '    if x:\n        a = 8', '    if x:\n        a = 8\n    b = 2\n'],
  ])('does not add the indent a second time when old_string left it out: %s', async (_, old, now, want) => {
    for (const end of ['\n', '\r\n']) {
      const r = await change(`def f(x):\n    a = 8\n    b = 2\n`.replaceAll('\n', end), old, now);
      expect(r.output).toMatch(/^Edited a\.py\.\nLines 1-/);
      expect(r.text).toBe(`def f(x):\n${want}`.replaceAll('\n', end));
    }
  });

  it('does not move the next line into the block of a first line that it removes', async () => {
    const r = await change('if x:\n    a = 8\n    b = 1\nc = 2\n', 'b = 1\nc = 2', 'c = 2');
    expect(r.text).toBe('if x:\n    a = 8\nc = 2\n');
  });

  it.each([
    ['the same line deeper', '    a()\n', 'a()', '    a()', '        a()\n'],
    ['both lines deeper', '    a()\n    b()\n', 'a()\n    b()', '    c()\n        b()', '        c()\n        b()\n'],
    [
      'a line a new block needs',
      'if x:\n    if y:\n    a = 8\n',
      'a = 8',
      '    a = 9',
      'if x:\n    if y:\n        a = 9\n',
    ],
    ['text in the middle of a line', 'x = a\n', 'a', '    b', 'x =     b\n'],
  ])('still moves lines that are meant to go deeper: %s', async (_, text, old, now, want) => {
    expect((await change(text, old, now)).text).toBe(want);
  });

  it('leaves out the second indent at each copy that has it, with replace_all', async () => {
    const d = tempDir('all');
    writeFileSync(join(d, 'a.py'), 'if x:\n    a = 8\nelse:\n    a = 8\n');
    await edit(d, { path: 'a.py', old_string: 'a = 8', new_string: '    a = 9', replace_all: true } as never);
    expect(readFileSync(join(d, 'a.py'), 'utf8')).toBe('if x:\n    a = 9\nelse:\n    a = 9\n');
  });

  it.each([
    [
      'a.py',
      'a = 8',
      '    a = 9',
      ' Leave the indent out of the first line of new_string, or change each place on its own.',
    ],
    [
      'a.txt',
      'a = 8',
      '    a = 9',
      ' Leave the indent out of the first line of new_string, or change each place on its own.',
    ],
    ['a.py', 'a = 8', '    a = 9\n    b = 1', ' Change each place on its own.'],
  ])(
    'refuses replace_all in %s when only some copies have the indent new_string starts with',
    async (path, old, now, advice) => {
      const d = tempDir('depths');
      for (const end of ['\n', '\r\n']) {
        const text = 'if x:\n    a = 8\na = 8\nif y:\n    if z:\n        a = 8\n'.replaceAll('\n', end);
        writeFileSync(join(d, path), text);
        const r = (await edit(d, { path, old_string: old, new_string: now, replace_all: true } as never)) as ToolResult;
        expect(r.isError).toBe(true);
        expect(r.output).toBe(
          `old_string is in the file 3 times, at different indents, and new_string starts with the indent of only some of them. Nothing was changed.${advice}`,
        );
        expect(readFileSync(join(d, path), 'utf8')).toBe(text);
      }
    },
  );

  it.each([
    ['without an indent in new_string', 'a = 8', 'a = 9', 'if x:\n    a = 9\na = 9\n'],
    ['when every line goes deeper', 'a = 8', '    a = 8', 'if x:\n        a = 8\n    a = 8\n'],
  ])('changes copies at different indents with replace_all %s', async (_, old, now, want) => {
    const d = tempDir('depths-ok');
    writeFileSync(join(d, 'a.txt'), 'if x:\n    a = 8\na = 8\n');
    await edit(d, { path: 'a.txt', old_string: old, new_string: now, replace_all: true } as never);
    expect(readFileSync(join(d, 'a.txt'), 'utf8')).toBe(want);
  });

  it('leaves an indent that is part of the copy before with that copy, with replace_all', async () => {
    const d = tempDir('touching');
    writeFileSync(join(d, 'a.txt'), 'a\n    \n    b\n');
    await edit(d, { path: 'a.txt', old_string: '\n    ', new_string: '    c\n    ', replace_all: true } as never);
    expect(readFileSync(join(d, 'a.txt'), 'utf8')).toBe('a    c\n        c\n    b\n');
  });

  it('shows the lines as they are in the file after moving them to its indents', async () => {
    const r = await change(
      'class A:\n    def f(self):\n        a()\n',
      'def f(self):\n    a()',
      'def f(self):\n    b()',
    );
    expect(r.output).toContain('Lines 1-4 now read:\n    1  class A:\n    2      def f(self):\n    3          b()');
  });
});
