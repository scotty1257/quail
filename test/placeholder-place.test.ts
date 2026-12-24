import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { editFileTool, writeFileTool } from '../src/tools/edit';
import type { ToolResult } from '../src/tools/registry';
import { tempDir, toolCtx } from './helpers';

const text = (...lines: string[]) => `${lines.join('\n')}\n`;

/** The summaries of making the change with edit_file and with write_file, and the file after each. */
async function change(name: string, before: string, after: string) {
  const dir = tempDir('placeholder-place');
  const file = join(dir, name);
  const ctx = toolCtx(dir) as never;
  const made = [];
  for (const run of [
    () => editFileTool.run({ path: name, old_string: before, new_string: after } as never, ctx),
    () => writeFileTool.run({ path: name, content: after } as never, ctx),
  ]) {
    writeFileSync(file, before);
    const r = (await run()) as ToolResult;
    made.push({ refused: r.summary === 'placeholder rejected', text: readFileSync(file, 'utf8') });
  }
  return made;
}

const PROTOCOL = ['class Reader(Protocol):', '    def read(self) -> str:', '        ...', ''];
const FILE = ['class File:', '    def read(self) -> str:', '        return self.text'];
const REST = '// ... existing code ...';
/** A doctest has a `...` of its own at the end of a block, and in a traceback. */
const LOOP = [
  ...['    >>> for y in range(2):', '    ...     f(y)', '    ...'],
  ...['    >>> f(None)', '    Traceback (most recent call last):', '        ...', '    ValueError: no'],
];

// Each file has an honest placeholder somewhere, and the edit writes the same line in place of other code (#369).
describe('a placeholder that the file has in another place', () => {
  it.each<[string, string, string[], string[]]>([
    ['a Python function', 'a.py', [...PROTOCOL, 'def f(x):', '    return x'], [...PROTOCOL, 'def f(x):', '    ...']],
    ['a method of the same name', 'a.py', [...PROTOCOL, ...FILE], [...PROTOCOL, ...FILE.slice(0, 2), '        ...']],
    [
      'a function in a .pyi file under a new name',
      'a.pyi',
      [...PROTOCOL, 'def f(x):', '    return x'],
      [...PROTOCOL, 'def g(x):', '    ...'],
    ],
    [
      'a Python method under a new name, where another class has the old one',
      'a.py',
      [...PROTOCOL, ...FILE, '', 'class Web:', '    def read(self) -> str:', '        return get(self.url)'],
      [...PROTOCOL, ...FILE, '', 'class Web:', '    def load(self) -> str:', '        ...'],
    ],
    [
      'part of a Python function with a doctest',
      'a.py',
      ['def f(x):', '    """', ...LOOP, '    """', '    y = x', '    return y'],
      ['def f(x):', '    """', ...LOOP, '    """', '    ...', '    return y'],
    ],
    [
      'part of a Python function',
      'a.py',
      [...PROTOCOL, 'def f(x):', '    y = x', '    return y'],
      [...PROTOCOL, 'def f(x):', '    ...', '    return y'],
    ],
    [
      'a Python function that had one in an if',
      'a.py',
      ['def f(x):', '    if x:', '        ...', '    return x'],
      ['def f(x):', '    ...'],
    ],
    [
      'a Python function, as a comment',
      'a.py',
      ['def a():', '    # ... existing code ...', '    return 1', '', 'def f(x):', '    return x'],
      ['def a():', '    # ... existing code ...', '    return 1', '', 'def f(x):', '    # ... existing code ...'],
    ],
    [
      'a JavaScript function',
      'a.js',
      ['function a() {', `  ${REST}`, '}', 'function f(x) {', '  return x;', '}'],
      ['function a() {', `  ${REST}`, '}', 'function f(x) {', `  ${REST}`, '}'],
    ],
    [
      'a JavaScript function that also gets a parameter',
      'a.js',
      ['function a() {', `  ${REST}`, '}', 'const f = (x) => {', '  return x;', '};'],
      ['function a() {', `  ${REST}`, '}', 'const f = (x, y) => {', `  ${REST}`, '};'],
    ],
    [
      'a JavaScript function, where the other one is filled in',
      'a.js',
      ['function a() {', `  ${REST}`, '}', 'function f(x) {', '  return x;', '}'],
      ['function a() {', '  return 1;', '}', 'function f(x, y) {', `  ${REST}`, '}'],
    ],
    [
      'a TypeScript method of the same name in another class',
      'a.ts',
      ['class A {', '  read() {', '    ...', '  }', '}', 'class B {', '  read() {', '    return 1;', '  }', '}'],
      ['class A {', '  read() {', '    return 2;', '  }', '}', 'class B {', '  read() {', '    ...', '  }', '}'],
    ],
    [
      'a test',
      'a.test.ts',
      ["it('reads', () => {", `  ${REST}`, '});', "it('writes', () => {", '  write();', '});'],
      ["it('reads', () => {", '  read();', '});', "it('writes', () => {", `  ${REST}`, '});'],
    ],
    [
      'a Go method',
      'a.go',
      ['func (s *S) A() {', `\t${REST}`, '}', 'func (s *S) F() int {', '\treturn 1', '}'],
      ['func (s *S) A() {', '\ta()', '}', 'func (s *S) F() int {', `\t${REST}`, '}'],
    ],
    [
      'a C function with its brace on the next line',
      'a.c',
      ['int a(int x)', '{', `    ${REST}`, '}', 'int f(int x)', '{', '    return x;', '}'],
      ['int a(int x)', '{', '    return 1;', '}', 'int f(int x)', '{', `    ${REST}`, '}'],
    ],
    [
      'a function with a signature on several lines',
      'a.ts',
      [
        'function a(',
        '  x: number,',
        ') {',
        `  ${REST}`,
        '}',
        'function f(',
        '  x: number,',
        ') {',
        '  return x;',
        '}',
      ],
      [
        'function a(',
        '  x: number,',
        ') {',
        '  return 1;',
        '}',
        'function f(',
        '  x: number,',
        ') {',
        `  ${REST}`,
        '}',
      ],
    ],
    [
      'a Ruby method',
      'a.rb',
      ['def a', '  # rest of the code', 'end', 'def f(x)', '  x', 'end'],
      ['def a', '  1', 'end', 'def f(x)', '  # rest of the code', 'end'],
    ],
    [
      'more of the same function',
      'a.js',
      ['function f(x) {', `  ${REST}`, '  a();', '  return x;', '}'],
      ['function f(x) {', `  ${REST}`, `  ${REST}`, '  return x;', '}'],
    ],
    ['more of the top level', 'a.js', [REST, 'a();', 'b();'], [REST, 'a();', REST]],
    // The function that had the placeholder goes, and another gets a new name and the placeholder (#517).
    [
      'part of a JavaScript function that gets another name',
      'a.js',
      ['function a() {', `  ${REST}`, '  b();', '}', 'function f(x) {', '  y(x);', '  return x;', '}'],
      ['function g(x) {', '  y(x);', `  ${REST}`, '}'],
    ],
    [
      'the code of a JavaScript function that gets another name',
      'a.js',
      ['function a() {', `  ${REST}`, '}', 'function f(x) {', '  y(x);', '  return x;', '}'],
      ['function g(x) {', `  ${REST}`, '}'],
    ],
    [
      'the code around a JavaScript function that goes',
      'a.js',
      ['function a() {', `  ${REST}`, '}', 'b();', 'c();'],
      [REST, 'c();'],
    ],
    [
      'the code of a JavaScript function, where the one at the top level goes',
      'a.js',
      [REST, 'function f(x) {', '  y(x);', '  return x;', '}'],
      ['function g(x) {', `  ${REST}`, '}'],
    ],
    [
      'part of a Python function that gets another name',
      'a.py',
      ['def s(x):', '    ...', '', 'def f(x):', '    y = 1', '    z = 2', '    return x'],
      ['def g(x):', '    y = 1', '    ...', '    return x'],
    ],
  ])('is refused in place of %s', async (_, name, before, after) => {
    for (const end of ['\n', '\r\n']) {
      const [old, now] = [before, after].map((lines) => text(...lines).replaceAll('\n', end));
      const refused = { refused: true, text: old };
      expect(await change(name, old, now)).toEqual([refused, refused]);
    }
  });

  it.each<[string, string, string[], string[]]>([
    [
      'beside a line that changes',
      'a.js',
      ['function f(x) {', `  ${REST}`, '  return x;', '}'],
      ['function f(x) {', `  ${REST}`, '  return x + 1;', '}'],
    ],
    [
      'in a function that gets another name',
      'a.js',
      ['function f(x) {', `  ${REST}`, '  return x;', '}'],
      ['function g(x) {', `  ${REST}`, '  return x;', '}'],
    ],
    [
      'in a method that gets another name, where another class has the old one',
      'a.ts',
      ['class A {', '  read() {', `    ${REST}`, '  }', '}', 'class B {', '  read() {', '    return 1;', '  }', '}'],
      ['class A {', '  load() {', `    ${REST}`, '  }', '}', 'class B {', '  read() {', '    return 1;', '  }', '}'],
    ],
    [
      'in a new method beside one that moves to another class with its code',
      'a.py',
      ['class A:', '    def a(self):', '        return 1', '', 'class B(Protocol):', '    x: int'],
      ['class A(Protocol):', '    def s(self):', '        ...', '', 'class B:', '    def a(self):', '        return 1'],
    ],
    [
      'in a function that gets another name, where another one goes',
      'a.js',
      ['function f(x) {', `  ${REST}`, '  return x;', '}', 'function a() {', '  b();', '}'],
      ['function g(x) {', `  ${REST}`, '  return x;', '}'],
    ],
    [
      'in a function that gets another name, as another one does',
      'a.js',
      ['function f(x) {', `  ${REST}`, '}', 'function a() {', '  b();', '}'],
      ['function g(x) {', `  ${REST}`, '}', 'function c() {', '  b();', '}'],
    ],
    [
      'in a method that gets another name with its class',
      'a.ts',
      ['class A {', '  read() {', `    ${REST}`, '    a();', '  }', '}'],
      ['class B {', '  load() {', `    ${REST}`, '    a();', '  }', '}'],
    ],
    [
      'in a block that is put around it',
      'a.js',
      ['a();', REST, 'b();', 'c();'],
      ['a();', 'function f() {', `  ${REST}`, '}', 'b();', 'c();'],
    ],
    [
      'in a block that is taken away',
      'a.js',
      ['a();', 'function f() {', `  ${REST}`, '  b();', '}'],
      ['a();', REST, 'b();'],
    ],
    [
      'in a function that gets a parameter',
      'a.go',
      ['func F(x int) {', `\t${REST}`, '}'],
      ['func F(x int, y int) {', `\t${REST}`, '}'],
    ],
    [
      'in an if that changes, and one that is put around it',
      'a.py',
      ['def f(x):', '    if x:', '        ...', '    for y in x:', '        ...'],
      ['def f(x):', '    if not x:', '        ...', '    try:', '        for y in x:', '            ...'],
    ],
    [
      'in a function that moves down and into a class',
      'a.js',
      ['function f(x) {', `  ${REST}`, '}', 'function g() {', '  return 1;', '}'],
      ['function g() {', '  return 1;', '}', 'class A {', '  f(x) {', `    ${REST}`, '  }', '}'],
    ],
    [
      'in a doctest, also a new one',
      'a.py',
      ['def f(x):', '    """', ...LOOP, '    """', '    return x'],
      ['def f(x):', '    """', ...LOOP, ...LOOP, '    """', '    return x'],
    ],
    [
      'after a comment at the start of the line',
      'a.py',
      ['def f(x):', '    a = 1', '# not yet', '    # ... existing code ...', '    return a'],
      ['def f(x):', '    a = 2', '# not yet', '    # ... existing code ...', '    return a'],
    ],
    [
      'in a Protocol while a class with a method of the same name goes',
      'a.py',
      [...PROTOCOL, ...FILE],
      [...PROTOCOL, 'x = 1'],
    ],
    [
      'in a .pyi file where one function changes and one is added',
      'a.pyi',
      [...PROTOCOL, 'def a(x) -> int:', '    ...', '', '@overload', 'def b(x: int) -> int:', '    ...'],
      [
        ...PROTOCOL,
        ...['def a(x, y) -> int:', '    ...', '', '@overload', 'def b(x: int) -> int:', '    ...'],
        ...['@overload', 'def b(x: str) -> str:', '    ...', '', 'def c() -> None:', '    ...'],
      ],
    ],
  ])('is accepted where it was: %s', async (_, name, before, after) => {
    const kept = { refused: false, text: text(...after) };
    expect(await change(name, text(...before), text(...after))).toEqual([kept, kept]);
  });

  it('is refused at the end of a file that has one, with append', async () => {
    const dir = tempDir('placeholder-append');
    const before = text('function a() {', `  ${REST}`, '}');
    writeFileSync(join(dir, 'a.js'), before);
    const content = text('function f(x) {', `  ${REST}`, '}');
    const r = await writeFileTool.run({ path: 'a.js', content, append: true } as never, toolCtx(dir) as never);
    expect((r as ToolResult).summary).toBe('placeholder rejected');
    expect(readFileSync(join(dir, 'a.js'), 'utf8')).toBe(before);
  });
});
