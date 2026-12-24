import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEFAULTS } from '../src/config';
import { codeNavTool, locate, splitSymbol } from '../src/tools/code';
import { realTempDir, toolCtx } from './helpers';

const GO = [
  'package main',
  '',
  'type Client struct{}',
  'type Server struct{}',
  '',
  'func (c *Client) Handle(n int) int { return n }',
  'func (s *Server) Handle(n int) int { return n }',
].join('\n');

/** A project without language servers, so lookups are answered from the repo map. */
function project() {
  const cwd = realTempDir('nav-names');
  mkdirSync(join(cwd, 'src'));
  writeFileSync(join(cwd, 'srv.go'), GO);
  writeFileSync(join(cwd, 'src', 'note.ts'), 'export class Box {\n  open() {}\n}\n');
  writeFileSync(join(cwd, 'list.rb'), 'class List\n  def empty?\n    true\n  end\nend\n');
  const lsp = { ts: 'off', go: 'off', rb: 'off' };
  const ctx = toolCtx(cwd, { ...structuredClone(DEFAULTS), lsp });
  return async (args: Parameters<typeof codeNavTool.run>[0]) => {
    const r = await codeNavTool.run(args, ctx);
    return typeof r === 'string' ? { output: r } : r;
  };
}

describe('code_nav symbols, as a model writes them', () => {
  it.each([
    ['parseArgs', 'parseArgs', undefined],
    ['Session.run', 'run', 'Session'],
    ['Parser::parse', 'parse', 'Parser'],
    ['Parser#parse()', 'parse', 'Parser'],
    ['a.b.run(x.y, z)', 'run', 'b'],
    ['(*Server).Handle', 'Handle', 'Server'],
    ['(s *Server) Handle', 'Handle', 'Server'],
    ['func (s *Server) Handle(n int) int', 'Handle', 'Server'],
    ['*Server', 'Server', undefined],
    ['ptr->next', 'next', 'ptr'],
    ['Box<T>', 'Box', undefined],
    ['<Box>', 'Box', undefined],
    ['Map<string, List<Foo.Bar>>.get', 'get', 'Map'],
    ['Vec::<T>::new', 'new', 'Vec'],
    ['items[0]', 'items', undefined],
    ['Box?', 'Box', undefined],
    ['$store.café', 'café', '$store'],
    ['my-func', 'my-func', undefined],
    ['makeBox: string', 'makeBox', undefined],
  ])('%s', (symbol, name, container) => {
    expect(splitSymbol(symbol)).toEqual({ name, container });
    expect(locate([`x ${container ?? ''} ${name} y`], symbol)).toEqual({
      line: 0,
      character: 3 + (container ?? '').length,
    });
  });

  it('finds a Go method by its receiver, with and without the file', async () => {
    const nav = project();
    for (const path of ['srv.go', undefined])
      expect((await nav({ action: 'definition', symbol: '(*Server).Handle', path })).output).toContain(
        'srv.go:7: func (s *Server) Handle(n int) int',
      );
    expect((await nav({ action: 'references', symbol: '*Server', path: 'srv.go' })).output).toContain('srv.go:4');
  });

  it('finds a Ruby method whose name ends in a question mark', async () => {
    expect((await project()({ action: 'definition', symbol: 'List#empty?' })).output).toContain('list.rb:2');
  });

  it.each([
    ['my-func', 'run.sh:2: '],
    ['Money::operator==', 'money.cpp:3: '],
    ['operator==', 'money.cpp:3: '],
    ['Coin#==', 'coin.rb:6: '],
    ['name=', 'coin.rb:3: '],
    ['Coin#name', 'coin.rb:2: '],
    ['class Box extends Shape', 'shapes.ts:2: '],
    ['class Box<T> extends Shape<T> {', 'shapes.ts:2: '],
    ['type Alias = Box', 'shapes.ts:3: '],
    ['makeBox: string', 'shapes.ts:4: '],
  ])('%s is the thing declared, not a word beside it', async (symbol, place) => {
    const cwd = realTempDir('nav-declared');
    writeFileSync(join(cwd, 'run.sh'), 'func() { :; }\nmy-func() { func; }\n');
    writeFileSync(
      join(cwd, 'money.cpp'),
      'struct Money {\n  int cents;\n  bool operator==(const Money& o) const { return cents == o.cents; }\n};\n',
    );
    writeFileSync(join(cwd, 'bill.rb'), 'class Bill\n  def ==(o)\n    true\n  end\nend\n');
    writeFileSync(
      join(cwd, 'coin.rb'),
      'class Coin\n  def name = @name\n  def name=(n)\n    @name = n\n  end\n  def ==(o)\n    true\n  end\nend\n',
    );
    writeFileSync(
      join(cwd, 'shapes.ts'),
      'export class Shape {}\nexport class Box extends Shape {}\nexport type Alias = Box;\nexport function makeBox(): string { return ""; }\nexport function string() {}\n',
    );
    const lsp = { ts: 'off', rb: 'off', cpp: 'off' };
    const ctx = toolCtx(cwd, { ...structuredClone(DEFAULTS), lsp });
    const r = await codeNavTool.run({ action: 'definition', symbol }, ctx);
    const [, ...found] = (typeof r === 'string' ? r : r.output).split('\n'); // after "[no language server …]"
    expect(found).toEqual([expect.stringContaining(place)]);
  });

  it('prefers the line that names the type itself, not a longer name that holds it', () => {
    const lines = ['HTTPServer.Handle(a)', 'Server.Handle(b)'];
    expect(locate(lines, 'Server.Handle')).toEqual({ line: 1, character: 7 });
  });

  it('says so when the symbol holds no name', async () => {
    const r = await project()({ action: 'definition', symbol: '+', path: 'srv.go' });
    expect(r).toMatchObject({ isError: true });
    expect(r.output).toBe('"+" is not a name code_nav can look up. Give one like parseArgs or Session.run.');
  });
});

describe('code_nav on a path that is not a file', () => {
  it.each(['diagnostics', 'outline', 'definition'] as const)(
    '%s answers at once and says what to do',
    async (action) => {
      const nav = project();
      expect(await nav({ action, symbol: 'Box', path: 'src/not.ts' })).toMatchObject({
        isError: true,
        output: 'File not found: src/not.ts. Did you mean: src/note.ts?',
      });
      expect(await nav({ action, symbol: 'Box', path: 'src' })).toMatchObject({
        isError: true,
        output: 'src is a directory, and code_nav needs a file. Use list_dir to see the files in it.',
      });
    },
  );
});
