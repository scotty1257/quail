import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { DEFAULTS } from '../src/config';
import { killAllLsp } from '../src/lsp';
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
    ['new Session().run()', 'run', 'Session'],
    ['open(a, (b)).run(c)', 'run', 'open'],
    ['connect(opts)?.close()', 'close', 'connect'],
    ['Session.create(x)::run', 'run', 'create'],
    ['def run(self, n=(1)) -> None:', 'run', 'def'],
    ['run(...args): Promise.All', 'run', undefined],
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
    ['class Bill < Record', 'bill.rb:1: '],
    ['type Server struct {', 'srv.go:2: '],
    ['type Pair[K any, V any] struct', 'srv.go:3: '],
    ['type Port int', 'srv.go:4: '],
    ['class Crate<T> where T : IShape', 'crate.cs:1: '],
    ['def where(name)', 'find.rb:2: '],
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
    writeFileSync(join(cwd, 'record.rb'), 'class Record\nend\n');
    writeFileSync(
      join(cwd, 'srv.go'),
      'package main\ntype Server struct{}\ntype Pair[K any, V any] struct{}\ntype Port int\n',
    );
    writeFileSync(join(cwd, 'crate.cs'), 'class Crate<T> where T : IShape { }\ninterface IShape { }\nclass T { }\n');
    writeFileSync(join(cwd, 'find.rb'), 'class Find\n  def where(name)\n    name\n  end\nend\n');
    const lsp = { ts: 'off', rb: 'off', cpp: 'off', go: 'off', cs: 'off' };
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

describe('code_nav on a member of a type that has none of that name', () => {
  const files = {
    'a.ts': 'export class Alpha {\n  open(): number {\n    return 1;\n  }\n}\n',
    'b.ts': 'export class Box { open(): void {} }\nexport class Lid extends Box {}\nexport class Zed {}\n',
    'c.ts': 'import { Lid } from "./b";\nnew Lid().open();\n',
    'util.rs': 'impl Money {\n    fn add(&self) {}\n}\n',
  };
  /** A project whose language server, if it has one, says that everything is defined on the first line of b.ts. */
  const inProject = (o: { server?: boolean; 'b.ts'?: string } = {}) => {
    const cwd = realTempDir('nav-elsewhere');
    for (const [name, text] of Object.entries(files)) writeFileSync(join(cwd, name), text);
    if (o['b.ts']) writeFileSync(join(cwd, 'b.ts'), o['b.ts']);
    const server = fileURLToPath(new URL('./fixtures/fake-lsp.mjs', import.meta.url));
    const ts = o.server ? `${process.execPath} ${server} ${join(cwd, 'b.ts')}` : 'off';
    const ctx = toolCtx(cwd, { ...structuredClone(DEFAULTS), lsp: { ts, rs: 'off' } });
    return async (args: Parameters<typeof codeNavTool.run>[0]) => {
      const r = await codeNavTool.run(args, ctx);
      return typeof r === 'string' ? r : r.output;
    };
  };
  afterAll(killAllLsp);

  it('names the types it found one in, and says the one asked for has none', async () => {
    const nav = inProject();
    const zed = await nav({ action: 'definition', symbol: 'Zed.open' });
    expect(zed).toContain('[No open was found in Zed itself. These are Alpha.open, Box.open.]');
    const refs = await nav({ action: 'references', symbol: 'Zed#open()' });
    expect(refs).toContain('[No open was found in Zed itself. This is Alpha.open. Also in the project: Box.open.]');
  });

  it.each(['Box.open', 'open', 'open(): void', 'Money::add'])('says nothing of the kind about %s', async (symbol) => {
    const nav = inProject();
    expect(await nav({ action: 'definition', symbol })).not.toContain('was found in');
  });

  it.each([
    ['definition', 'box.open', 'This is Box.open. Also in the project: Alpha.open.'],
    ['definition', 'lid.open', 'This is Alpha.open. Also in the project: Box.open.'],
    ['references', 'box.open()', 'This is Box.open. Also in the project: Alpha.open.'],
  ] as const)("says that it can't tell what a variable is: %s of %s", async (action, symbol, found) => {
    const start = `[code_nav can't tell what ${symbol.split('.')[0]} is. `;
    expect(await inProject({ server: true })({ action, symbol })).toContain(`${start}${found}]\n`);
    const both = found.replace('This is', 'These are').replace(/\. Also in the project: /, ', ');
    const listed = await inProject()({ action, symbol });
    expect(listed).toContain(`${start}${action === 'definition' ? both : found}]\n`);
    expect(listed).toMatch(/a\.ts:2: [\s\S]*b\.ts:1: |b\.ts:1: [\s\S]*a\.ts:2: /);
  });

  it('looks up the member of what a call gives, not the class or function that is called', async () => {
    const connect = { 'b.ts': `${files['b.ts']}export function connect(a: number) {}\n` };
    const nav = inProject(connect);
    const own = await nav({ action: 'definition', symbol: 'Box(1).open()' });
    expect(own).toMatch(/\]\nb\.ts:1: open\(\): void$/);
    expect(own).not.toContain('Box.open');
    const listed = await nav({ action: 'definition', symbol: 'connect(1).open()' });
    expect(listed).toContain("[code_nav can't tell what connect returns. These are Alpha.open, Box.open.]\n");
    expect(listed).toContain('b.ts:1: open(): void');
    expect(listed).not.toContain('function connect');
    // A language server knows what the call gives.
    const used = { action: 'definition', symbol: 'connect(1).open()', path: 'c.ts' } as const;
    expect(await inProject({ server: true, ...connect })(used)).toMatch(/^b\.ts:1\n/);
  });

  it('does so with a language server too', async () => {
    const nav = inProject({ server: true });
    const note = '[No open was found in Zed itself. This is Alpha.open. Also in the project: Box.open.]\n';
    for (const action of ['definition', 'references', 'hover'] as const)
      expect((await nav({ action, symbol: 'Zed.open' })).startsWith(note)).toBe(true);
    // From a use of it, the server knows which one is meant: it is the one Lid inherits.
    expect(await nav({ action: 'definition', symbol: 'Lid.open', path: 'c.ts' })).toMatch(
      /^\[No open was found in Lid itself\. This is Box\.open\.\]\nb\.ts:1\n/,
    );
    expect(await nav({ action: 'definition', symbol: 'Box.open' })).toMatch(/^b\.ts:1\n/);
    // The server may name an overload's signature, which the repo map doesn't list.
    const overloaded = inProject({ server: true, 'b.ts': `// Box\n${files['b.ts']}` });
    expect(await overloaded({ action: 'definition', symbol: 'Lid.open', path: 'c.ts' })).toContain('This is Box.open.');
  });
});

describe('code_nav without a language server, on a name in many places', () => {
  it('says how many there are when it shows only the first', async () => {
    const cwd = realTempDir('nav-many');
    writeFileSync(join(cwd, 'uses.ts'), 'hit();\n'.repeat(1000));
    for (let i = 0; i < 12; i++) writeFileSync(join(cwd, `d${i}.ts`), 'export function hit() {}\n');
    const ctx = toolCtx(cwd, { ...structuredClone(DEFAULTS), lsp: { ts: 'off' } });
    const ask = async (action: 'references' | 'definition') => {
      const r = await codeNavTool.run({ action, symbol: 'hit' }, ctx);
      return (typeof r === 'string' ? r : r.output).split('\n');
    };
    const refs = await ask('references');
    expect(refs).toHaveLength(62);
    expect(refs.at(-1)).toBe(
      '(Showing the first 60 of 1012 lines with hit. Use grep with a path or glob for the rest.)',
    );
    const defs = await ask('definition');
    expect(defs).toHaveLength(12);
    expect(defs.at(-1)).toBe('(Showing the first 10 of 12 definitions.)');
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
