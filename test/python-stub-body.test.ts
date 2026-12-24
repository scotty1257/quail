import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { editFileTool, lazyPlaceholder, writeFileTool } from '../src/tools/edit';
import type { ToolResult } from '../src/tools/registry';
import { tempDir, toolCtx } from './helpers';

const PROTOCOL = 'class Reader(Protocol):\n    def read(self) -> str:\n        ...\n';

describe('"..." as the body of a Python function or class (#369)', () => {
  it.each([
    ['a protocol method', PROTOCOL],
    [
      'overloads',
      '@overload\ndef f(x: int) -> int:\n    ...\n@overload\ndef f(x: str) -> str:\n    ...\ndef f(x):\n    return x\n',
    ],
    ['a class', 'class E(Exception):\n    ...\n\nclass F(E):\n    ...'],
    ['an async function with tabs', 'class A:\n\tasync def f(self):\n\t\t...\n\n\tx = 1\n'],
    ['a signature on several lines', 'def f(\n    a: int,\n    b: str = "(",\n) -> int:  # noqa: E501\n    ...\n'],
    ['a signature with a hanging indent', 'def f(a: int,\n      b: int) -> int:\n    ...\n'],
    ['a docstring above it', 'def f(a):\n    """Read it.\n\n    All of it.\n    """\n    ...\n'],
    [
      'a first line that lost its indent',
      'def read(self) -> str:\n        ...\n\n    def close(self) -> None:\n        ...',
    ],
  ])('is code, not a placeholder: %s', (_, text) => {
    expect(lazyPlaceholder(text, '', 'a.py')).toBeUndefined();
    expect(lazyPlaceholder(text, '', 'a.pyi')).toBeUndefined();
    expect(lazyPlaceholder(text, '', 'a.txt')).toBe('...');
  });

  it.each([
    ['after a statement', 'def f(x):\n    y = x\n    ...\n'],
    ['before a statement', 'def f(x):\n    ...\n    return x\n'],
    ['after a comment', 'def f(x):\n    # the parsing\n    ...\n'],
    ['at the top of the file', '...\ndef f(x):\n    return x\n'],
    ['at the level of the header', 'def f(x):\n...\n'],
    ['after a whole function', 'class A:\n    def f(self):\n        return 1\n    ...\n'],
    ['in an if', 'def f(x):\n    if x:\n        ...\n'],
    ['as one character', 'def f(x):\n    …\n'],
  ])('is still a placeholder %s', (_, text) => {
    expect(lazyPlaceholder(text, '', 'a.py')).toBeDefined();
  });

  it('is a placeholder where the file has a real body', () => {
    const old = 'def f(x):\n    y = x * 2\n    return y\n';
    expect(lazyPlaceholder('def f(x):\n    ...\n\ndef g():\n    return 1\n', old, 'a.py')).toBe('...');
  });

  it.each([
    ['a parameter more', 'def f(self, x):', 'def f(self, x, z=0):'],
    ['a return type', 'def f(self, x):', 'def f(self, x) -> int:'],
    ['a signature on more lines', 'def f(self, x):', 'def f(\n    self,\n    x,\n):'],
    ['async', 'def f(self, x):', 'async def f(self, x):'],
    ['a base class', 'class F:', 'class F(Base):'],
  ])('is a placeholder where the real body had a header without %s', async (_, before, after) => {
    const dir = tempDir('stub-header');
    const text = `${before}\n    y = 2\n    return y\n`;
    writeFileSync(join(dir, 'a.py'), text);
    const now = `${after}\n    ...\n`;
    const ctx = toolCtx(dir) as never;
    const edited = await editFileTool.run({ path: 'a.py', old_string: text, new_string: now } as never, ctx);
    const wrote = await writeFileTool.run({ path: 'a.py', content: now } as never, ctx);
    expect([edited, wrote].map((r) => (r as ToolResult).summary)).toEqual([
      'placeholder rejected',
      'placeholder rejected',
    ]);
    expect(readFileSync(join(dir, 'a.py'), 'utf8')).toBe(text);
  });

  it.each([
    ['a function', 'def f(x):\n    y = 2\n    return y\n', 'def g(x):\n    ...\n'],
    ['a class', 'class F:\n    def f(self):\n        return 1\n', 'class G:\n    ...\n'],
    [
      'a method among others',
      'class F:\n    def a(self):\n        return 1\n\n    def b(self):\n        return 2\n',
      'class F:\n    def a(self):\n        return 1\n\n    def c(self):\n        ...\n',
    ],
    [
      'a method of a class',
      'class F:\n    def a(self):\n        return 1\n',
      'class G:\n    def b(self):\n        ...\n',
    ],
    [
      'one method of a class',
      'class F(A):\n    def a(self):\n        return 1\n\n    def b(self):\n        return 2\n',
      'class G(A):\n    def a(self):\n        return 1\n\n    async def c(self):\n        ...\n',
    ],
    [
      'a function beside a new one with other code',
      'def a(self):\n    return 1\n',
      'def b(self):\n    ...\n\ndef helper(self):\n    return 2\n',
    ],
    [
      'a method beside a new one with less than half of its lines',
      'class F:\n    def a(self):\n        x = 1\n        y = 2\n        return x + y\n',
      'class F:\n    def b(self):\n        ...\n\n    def helper(self):\n        x = 1\n        return x\n',
    ],
    [
      'a method of a class beside a new class with other code',
      'class F:\n    def a(self):\n        return 1\n',
      'class G:\n    def b(self):\n        ...\n\nclass H:\n    def c(self):\n        return 2\n',
    ],
    [
      'a method of a renamed class beside one with the same code',
      'class F:\n    def a(self):\n        return 1\n\n    def c(self):\n        return 1\n',
      'class G:\n    def b(self):\n        ...\n\n    def c(self):\n        return 1\n',
    ],
  ])('is a placeholder in %s that gets another name in the same edit', async (_, before, after) => {
    const dir = tempDir('stub-renamed');
    writeFileSync(join(dir, 'a.py'), before);
    const ctx = toolCtx(dir) as never;
    const edited = await editFileTool.run({ path: 'a.py', old_string: before, new_string: after } as never, ctx);
    const wrote = await writeFileTool.run({ path: 'a.py', content: after } as never, ctx);
    for (const r of [edited, wrote] as ToolResult[]) expect(r.summary).toBe('placeholder rejected');
    expect(readFileSync(join(dir, 'a.py'), 'utf8')).toBe(before);
  });

  const LOAD = 'def load(x):\n    a = open(x)\n    b = a.read()\n    c = parse(b)\n    return c\n';
  /** Does the same as `load`, in other words. */
  const READ =
    'def read(path):\n    try:\n        return Path(path).read_text()\n    except OSError as e:\n        raise Missing(path) from e\n';
  const indented = (code: string) => code.replace(/^(?=.)/gm, '    ');
  /** What `load` does, in the methods of a class. */
  const LOADER =
    'class Loader:\n    def __init__(self, x):\n        a = open(x)\n        b = a.read()\n\n    def run(self):\n        c = parse(b)\n        return c\n';

  it.each([
    ['a function that becomes a class', LOAD, 'class load:\n    ...\n', 'same name'],
    ['the same on one line', LOAD, 'class load: ...\n', 'same name'],
    ['a function that becomes a class with another name', LOAD, 'class Loader:\n    ...\n', 'other name'],
    ['the same with a base and a docstring', LOAD, 'class Loader(Base):\n    """Loads."""\n    ...\n', 'other name'],
    ['the same on one line, with a comment', LOAD, 'class Loader(Base): ...  # later\n', 'other name'],
    ['a function that keeps its name, on one line', LOAD, 'def load(x) -> str: ...\n', 'same name'],
    [
      'an exception that gets another name',
      'class LoadError(Exception):\n    def __init__(self, path):\n        self.path = path\n',
      'class NotFound(LookupError): ...\n',
      'other name',
    ],
    ['a function that becomes a class about errors', LOAD, 'class ErrorLoader(Base): ...\n', 'other name'],
    ['a class that becomes a function', LOADER, 'def Loader(x):\n    ...\n', 'same name'],
    ['a class that becomes a function with another name', LOADER, 'def load(x):\n    ...\n', 'other name'],
    [
      'one of the methods that are taken out of a class',
      `${LOADER}\n    def stop(self):\n        close(a)\n`,
      `${LOAD}\ndef end(x):\n    ...\n`,
      'other name',
    ],
    [
      'a function that shares a line with one that is renamed',
      'def a(x):\n    y = x\n    return y\n\ndef b(x):\n    y = 2\n    z = 3\n    return y\n',
      'def a(x):\n    ...\n\ndef c(x):\n    y = 2\n    z = 3\n    return y\n',
      'same name',
    ],
  ])('is a placeholder in place of %s (#517)', async (_, before, after, name) => {
    const dir = tempDir('stub-kind');
    writeFileSync(join(dir, 'a.py'), before);
    const ctx = toolCtx(dir) as never;
    const edited = await editFileTool.run({ path: 'a.py', old_string: before, new_string: after } as never, ctx);
    const wrote = await writeFileTool.run({ path: 'a.py', content: after } as never, ctx);
    for (const r of [edited, wrote] as ToolResult[]) {
      expect(r.summary).toBe('placeholder rejected');
      expect(r.output.includes('make two separate edits')).toBe(name === 'other name');
    }
    expect(readFileSync(join(dir, 'a.py'), 'utf8')).toBe(before);
  });

  const ERROR = 'class LoadError(Exception):\n    ...\n\n';
  it.each([
    ['beside a function that becomes a class with its code', LOAD, ERROR + LOADER],
    ['beside a function that becomes a method', LOAD, `${ERROR}class Loader:\n${indented(LOAD)}`],
    [
      'beside a function that becomes a class without methods',
      LOAD,
      `${ERROR}class load:\n    a = open(x)\n    b = a.read()\n    c = parse(b)\n`,
    ],
    ['beside a class that is taken apart', `class F:\n${indented(LOAD)}`, `${LOAD}\ndef save(x):\n    ...\n`],
    [
      'in an interface that is pulled out',
      `class Reader:\n${indented(LOAD)}`,
      `class Reader(Protocol):\n    def load(x):\n        ...\n\nclass File:\n${indented(LOAD)}`,
    ],
    [
      'where it was, in a class with a new name that loses another method',
      'class A:\n    def a(self):\n        return 1\n\n    def b(self):\n        ...\n',
      'class B:\n    def b(self):\n        ...\n',
    ],
    [
      'in a new exception, where a function is written anew under another name',
      LOAD,
      `class LoadError(Exception): ...\n\n${READ}`,
    ],
    [
      'in a new exception that only its base tells, where a function is written anew',
      LOAD,
      `class Missing(errors.AppError, KeyError):\n    """No such file."""\n    ...\n\n${READ}`,
    ],
    ['on the line of the header', LOAD, `@overload\ndef load(x: int) -> int: ...\nclass E(Exception): ...\n${LOAD}`],
    ['on the line of the header, where it was', 'def a(x) -> int: ...\n', 'def a(x, y=...) -> int: ...\n'],
    ['as a class where a function without code goes', 'def load(x):\n    pass\n', 'class load:\n    ...\n'],
  ])('is code %s (#517)', (_, before, after) => {
    for (const path of ['a.py', 'a.pyi']) expect(lazyPlaceholder(after, before, path)).toBeUndefined();
  });

  it.each([
    ['beside a function that stays', 'def f(x):\n    return x\n', 'def f(x):\n    return x\n\ndef g(x):\n    ...\n'],
    ['in a new class, where a function outside it goes', 'def f(x):\n    return x\n', PROTOCOL],
    [
      'beside one that is renamed and keeps its code',
      'def f(x):\n    return x\n',
      'def h(x):\n    return x\n\ndef g(x):\n    ...\n',
    ],
    [
      'in a new class, where another class is renamed with its method and keeps its code',
      'class F:\n    def a(self):\n        return 1\n',
      `${PROTOCOL}\nclass G:\n    def b(self):\n        return 1\n`,
    ],
    [
      'beside one that is renamed and keeps half of its lines',
      'def f(x):\n    y = x * 2\n    return y\n',
      'def h(x):\n    y = x * 2\n    return y + 1\n\ndef g(x):\n    ...\n',
    ],
    [
      'where its code moves to a function of another class',
      'class A:\n    def a(self):\n        return 1\n\nclass B:\n    x = 1\n',
      'class A:\n    def s(self):\n        ...\n\nclass B:\n    x = 1\n\n    def b(self):\n        return 1\n',
    ],
    [
      'beside a property whose setter becomes a method',
      'class F:\n    def x(self):\n        return self.y\n\n    def x(self, v):\n        self.y = v\n',
      'class F:\n    def x(self):\n        return self.y\n\n    def set_x(self, v):\n        self.y = v\n\n    def z(self):\n        ...\n',
    ],
    ['where a function without code goes', 'def f(x):\n    pass\n', 'def g(x):\n    ...\n'],
  ])('is code in a function with a new name %s', (_, before, after) => {
    expect(lazyPlaceholder(after, before, 'a.py')).toBeUndefined();
  });

  const TWO_EDITS =
    'If "b" is meant as a new stub and the old code should go, make two separate edits: remove the old code first, then add the stub.';

  it('names every stub that has a new name, so the advice is not followed for one of them alone', async () => {
    const dir = tempDir('stub-two-names');
    const before = 'def a(x):\n    return 1\n\ndef b(x):\n    return 2\n';
    writeFileSync(join(dir, 'a.py'), before);
    const after = 'def c(x):\n    ...\n\ndef d(x):\n    ...\n';
    const args = { path: 'a.py', old_string: before, new_string: after } as never;
    expect(((await editFileTool.run(args, toolCtx(dir) as never)) as ToolResult).output).toMatch(
      / If "c", "d" are all meant as new stubs and the old code should go, .* then add the stubs\.$/,
    );
  });

  it('says that two separate edits work when the function has a new name, and they do', async () => {
    const dir = tempDir('stub-two-edits');
    const before = 'class F:\n    def a(self):\n        return 1\n';
    const after = 'class G:\n    def b(self):\n        ...\n';
    writeFileSync(join(dir, 'a.py'), before);
    const ctx = toolCtx(dir) as never;
    const change = (old_string: string, new_string: string) =>
      editFileTool.run({ path: 'a.py', old_string, new_string } as never, ctx) as Promise<ToolResult>;
    expect((await change(before, after)).output).toBe(
      `new_string contains a placeholder ("...") instead of real code. Never elide code: replace only the exact lines you are changing, and write them out in full. ${TWO_EDITS}`,
    );
    const wrote = (await writeFileTool.run({ path: 'a.py', content: after } as never, ctx)) as ToolResult;
    expect(wrote.output).toBe(
      `content contains a placeholder ("...") instead of real code. Write the complete content. ${TWO_EDITS}`,
    );

    expect((await change(before, 'class G:\n    pass\n')).isError).toBeFalsy();
    expect((await change('    pass\n', '    def b(self):\n        ...\n')).isError).toBeFalsy();
    expect(readFileSync(join(dir, 'a.py'), 'utf8')).toBe(after);
  });

  it('is a placeholder in a method, where another class gets one of that name with other code', () => {
    const before = 'class A:\n    def a(self):\n        return 1\n\nclass B:\n    x = 1\n';
    const after =
      'class A:\n    def a(self):\n        ...\n\nclass B:\n    x = 1\n\n    def a(self):\n        return 2\n';
    expect(lazyPlaceholder(after, before, 'a.py')).toBe('...');
  });

  it.each([
    [
      'a function under a new name while another loses its body under its own',
      'def a(x):\n    return 1\n\ndef b(x):\n    return 2\n',
      'def a(x):\n    ...\n\ndef c(x):\n    ...\n',
    ],
    [
      'the same the other way round',
      'def b(x):\n    return 2\n\ndef a(x):\n    return 1\n',
      'def c(x):\n    ...\n\ndef a(x):\n    ...\n',
    ],
    [
      'a function under a new name while a comment stands for the code of another',
      'def a(x):\n    return 1\n\ndef b(x):\n    return 2\n',
      'def c(x):\n    ...\n\ndef a(x):\n    # ... existing code ...\n',
    ],
    ['a function that keeps its name', 'def b(x):\n    return x\n', 'def b(x):\n    ...\n'],
    ['part of a function', 'def a(x):\n    y = x\n    return y\n', 'def b(x):\n    ...\n    return y\n'],
    ['a comment', 'def a(x):\n    return x\n', 'def b(x):\n    # ... existing code ...\n'],
  ])('does not offer two edits for a placeholder in place of %s', async (_, before, after) => {
    const dir = tempDir('stub-one-edit');
    writeFileSync(join(dir, 'a.py'), before);
    const r = await editFileTool.run(
      { path: 'a.py', old_string: before, new_string: after } as never,
      toolCtx(dir) as never,
    );
    expect((r as ToolResult).summary).toBe('placeholder rejected');
    expect((r as ToolResult).output).toMatch(/write them out in full\.$/);
  });

  it('is a placeholder where the real body was on the line of the header', () => {
    expect(lazyPlaceholder('def f(x):\n    ...\n', 'def f(x): return x * 2\n', 'a.py')).toBe('...');
    expect(lazyPlaceholder('def f(x):\n    ...\n', 'def f(x) -> int: ...\n', 'a.py')).toBeUndefined();
  });

  it('is code where another function with the same header keeps its body', async () => {
    const real = 'class File:\n    def read(self) -> str:\n        return self.text\n';
    expect(lazyPlaceholder(PROTOCOL + real, real, 'a.py')).toBeUndefined();
    const dir = tempDir('stub-append');
    writeFileSync(join(dir, 'a.py'), real.replaceAll('\n', '\r\n'));
    const args = { path: 'a.py', content: PROTOCOL, append: true };
    expect(((await writeFileTool.run(args as never, toolCtx(dir) as never)) as ToolResult).isError).toBeFalsy();
  });

  it.each(['pass', 'raise NotImplementedError', '"""Doc."""\n    pass', '"""Doc."""\n\ny = 1'])(
    'can take the place of %s',
    (body) => {
      expect(lazyPlaceholder('def f(x):\n    ...\n', `def f(x):\n    ${body}\n`, 'a.py')).toBeUndefined();
    },
  );

  it('is written by write_file and edit_file, and refused in JavaScript', async () => {
    const dir = tempDir('stub-body');
    const run = async (tool: { run(a: never, c: never): unknown }, args: Record<string, unknown>) =>
      (await tool.run(args as never, toolCtx(dir) as never)) as ToolResult;
    expect((await run(writeFileTool, { path: 'a.py', content: PROTOCOL })).isError).toBeFalsy();
    const added = 'class E(Exception):\n    ...\n';
    expect((await run(writeFileTool, { path: 'a.py', content: added, append: true })).isError).toBeFalsy();
    writeFileSync(join(dir, 'b.py'), 'x = 1\n');
    const r = await run(editFileTool, { path: 'b.py', old_string: 'x = 1', new_string: `x = 1\n\n${added}` });
    expect(r.isError).toBeFalsy();
    expect(readFileSync(join(dir, 'a.py'), 'utf8')).toBe(PROTOCOL + added);
    const js = await run(writeFileTool, { path: 'a.js', content: 'function a() {\n  ...\n}\n' });
    expect(js.summary).toBe('placeholder rejected');
  });
});
