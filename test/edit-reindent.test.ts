import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { editFileTool } from '../src/tools/edit';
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
    writeFileSync(join(d, 'a.py'), 'def f():\n\tx = 1\n');
    await edit(d, { path: 'a.py', old_string: '    x = 1', new_string: '    x = 1\n        if x:\n          y = 2' });
    expect(readFileSync(join(d, 'a.py'), 'utf8')).toBe('def f():\n\tx = 1\n\t    if x:\n\t      y = 2\n');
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
});
