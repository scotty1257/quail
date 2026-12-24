import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiIndex } from '../src/apidocs/apiindex';
import { missingMemberHints, relatedDocs } from '../src/apidocs/lookup';
import { cleanXml, parseJsonDocs, parseMarkdownDocs, parseXmlDocs } from '../src/apidocs/parse';
import { DEFAULTS } from '../src/config';
import { extractEditBlocks } from '../src/llm/toolparse';
import { lspFor } from '../src/lsp';
import type { LspClient } from '../src/lsp/client';
import { diagnosticCode, formatDiagnostics } from '../src/lsp/diagnostics';
import type { Diagnostic } from '../src/lsp/protocol';
import { buildRepoIndex, tagFile } from '../src/repo/repomap';
import { codeNavTool, locate, withWarmup } from '../src/tools/code';
import { closestRegion, editFileTool, lazyPlaceholder, writeFileTool } from '../src/tools/edit';
import { condenseOutput } from '../src/tools/testoutput';
import { tempDir, toolCtx } from './helpers';

// The real lookup, so only the tests that stand a fake server in for it see one.
vi.mock('../src/lsp', async (original) => {
  const actual = await original<typeof import('../src/lsp')>();
  return { ...actual, lspFor: vi.fn(actual.lspFor) };
});

describe('repo map (tree-sitter)', () => {
  it('extracts signatures and members across languages', async () => {
    const cs = `namespace Acme {\n  public class PartBuilder : IBuilder {\n    public int Count { get; set; }\n    public bool Build(IModelDoc2 doc, string name) { return true; }\n  }\n}`;
    const defs = (await tagFile('a.cs', cs))!.defs.map((d) => `${d.depth} ${d.line} ${d.signature}`);
    expect(defs).toEqual([
      '0 2 public class PartBuilder : IBuilder',
      '1 3 public int Count',
      '1 4 public bool Build(IModelDoc2 doc, string name)',
    ]);

    const ts = `export interface Opts { a: number }\nexport class S {\n  run(x: string): void {}\n}\nexport const f = (a: number) => a;\nfunction local() { const inner = () => 1; }\n`;
    expect((await tagFile('a.ts', ts))!.defs.map((d) => d.signature)).toEqual([
      'interface Opts',
      'class S',
      'run(x: string): void',
      'const f = (a: number) =>',
      'function local()',
    ]);

    const py = `class Foo(Base):\n    def bar(self, x: int) -> str:\n        def inner(): pass\n        return ''\n`;
    expect((await tagFile('a.py', py))!.defs.map((d) => d.signature)).toEqual([
      'class Foo(Base)',
      'def bar(self, x: int) -> str',
    ]);

    const go = `package m\ntype S struct { A int }\nfunc (s *S) Do(x int) error { return nil }\n`;
    expect((await tagFile('a.go', go))!.defs.map((d) => d.name)).toEqual(['S', 'Do']);
  });

  it('ranks files that the rest of the repo depends on first', async () => {
    const d = tempDir('code');
    writeFileSync(join(d, 'core.ts'), 'export function parseThing(s: string) { return s; }\n');
    writeFileSync(join(d, 'leaf.ts'), 'export function leafOnly() {}\n');
    for (const n of ['a', 'b', 'c'])
      writeFileSync(
        join(d, `${n}.ts`),
        `import { parseThing } from './core';\nexport function use${n}() { return parseThing('x'); }\n`,
      );
    const idx = (await buildRepoIndex(d, ['a.ts', 'b.ts', 'c.ts', 'core.ts', 'leaf.ts']))!;
    expect(idx.map.split('\n')[0]).toBe('core.ts');
    expect(idx.map.indexOf('leaf.ts')).toBeGreaterThan(idx.map.indexOf('core.ts'));
    expect(idx.defs.get('parseThing')).toEqual([
      { file: 'core.ts', line: 1, signature: 'function parseThing(s: string)', isFunction: true },
    ]);
  });
});

describe('code_nav with a qualified symbol and no path', () => {
  const A = 'export class Lexer {\n  parse(src: string) {\n    return src;\n  }\n}\n';
  const B = 'export class Parser {\n  parse(src: string) {\n    return src;\n  }\n}\n';
  const project = () => {
    const d = tempDir('qualifier');
    writeFileSync(join(d, 'a.ts'), A);
    writeFileSync(join(d, 'b.ts'), B);
    return d;
  };
  // No language server, so the answer comes from the repo map and the test does not depend on what is installed.
  const definition = async (d: string, symbol: string) => {
    const config = structuredClone(DEFAULTS);
    config.lsp = { ts: 'off' };
    const r = await codeNavTool.run({ action: 'definition', symbol } as never, toolCtx(d, config) as never);
    return (r as { output: string }).output;
  };

  it('leaves the repo map text unchanged', async () => {
    const idx = (await buildRepoIndex(project(), ['a.ts', 'b.ts']))!;
    expect(idx.map).toBe(
      'a.ts\n  1: class Lexer\n    2: parse(src: string)\nb.ts\n  1: class Parser\n    2: parse(src: string)',
    );
  });

  it.each(['Parser.parse', 'Parser::parse', 'Parser#parse', 'Parser.parse()'])(
    'finds the method in the named class (%s)',
    async (symbol) => {
      const out = await definition(project(), symbol);
      expect(out).toMatch(/^b\.ts:2: parse/m);
      expect(out).not.toContain('a.ts');
    },
  );

  it('finds the method of the other class too', async () => {
    const out = await definition(project(), 'Lexer.parse');
    expect(out).toMatch(/^a\.ts:2: parse/m);
    expect(out).not.toContain('b.ts');
  });

  it('falls back to every definition of the name when no class matches', async () => {
    const out = await definition(project(), 'Nope.parse');
    expect(out).toMatch(/a\.ts:2: parse/);
    expect(out).toMatch(/b\.ts:2: parse/);
  });
});

describe('code_nav warm-up', () => {
  // Only the `started` time and object identity matter to withWarmup, so a plain object stands in for the client.
  const client = (started = Date.now()) => ({ started }) as unknown as LspClient;
  const isEmpty = (x: unknown[]) => x.length === 0;

  afterEach(() => {
    vi.useRealTimers();
  });

  it('answers an empty result at once from a server that has answered before', async () => {
    const c = client();
    expect(await withWarmup(c, async () => [{ uri: 'file:///a.ts' }], isEmpty)).toHaveLength(1);
    const fn = vi.fn(async () => []);
    const started = Date.now();
    expect(await withWarmup(c, fn, isEmpty)).toEqual([]);
    expect(Date.now() - started).toBeLessThan(500);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('retries a young server that has not answered yet, and only once', async () => {
    vi.useFakeTimers();
    const fn = vi.fn(async () => []);
    const done = withWarmup(client(), fn, isEmpty);
    await vi.advanceTimersByTimeAsync(1500);
    expect(await done).toEqual([]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('does not retry once the server is older than the warm-up window', async () => {
    const fn = vi.fn(async () => []);
    expect(await withWarmup(client(Date.now() - 31_000), fn, isEmpty)).toEqual([]);
    expect(fn).toHaveBeenCalledTimes(1);
  });
});

describe('code_nav positions', () => {
  it('finds the symbol (preferring the given line and qualifier)', () => {
    const lines = ['const x = add(1)', 'function add(a) {}', 'obj.add(2)'];
    expect(locate(lines, 'add')).toEqual({ line: 0, character: 10 });
    expect(locate(lines, 'add', 3)).toEqual({ line: 2, character: 4 });
    expect(locate(lines, 'obj.add')).toEqual({ line: 2, character: 4 });
    expect(locate(lines, 'nope')).toBeUndefined();
  });
});

const XML = `<doc><members>
<member name="T:SolidWorks.Interop.sldworks.IFeatureManager"><summary>Feature creation.</summary></member>
<member name="M:SolidWorks.Interop.sldworks.IFeatureManager.FeatureExtrusion3(System.Boolean,System.Double@,System.Object)"><summary>Creates an <c>extrude</c>.</summary><param name="Sd">Single direction</param><param name="Depth">Depth in meters</param><param name="Obj">unused</param></member>
<member name="M:SolidWorks.Interop.sldworks.IFeatureManager.FeatureFillet3(System.Int32,System.Double)"><summary>Creates a fillet. See <see cref="T:SolidWorks.Interop.swconst.swFeatureFilletOptions_e"/>.</summary><param name="Options">options</param><param name="R1">radius</param></member>
<member name="P:SolidWorks.Interop.sldworks.IModelDoc2.Extension"><summary>Gets the extension.</summary><value>IModelDocExtension</value></member>
<member name="M:SolidWorks.Interop.sldworks.IModelDoc2.#ctor"><summary>ctor</summary></member>
</members></doc>`;

describe('API docs', () => {
  const idx = new ApiIndex(parseXmlDocs(XML, 'sw.xml'));

  it('parses .NET XML docs into exact signatures', () => {
    const e = idx.exact('IFeatureManager.FeatureExtrusion3')[0];
    expect(e.signature).toBe('IFeatureManager.FeatureExtrusion3(bool Sd, ref double Depth, object Obj)');
    expect(e.summary).toBe('Creates an `extrude`.');
    expect(idx.exact('FeatureFillet3')[0].summary).toBe('Creates a fillet. See swconst.swFeatureFilletOptions_e.');
    expect(idx.exact('IModelDoc2.Extension')[0]).toMatchObject({
      kind: 'property',
      signature: 'property IModelDoc2.Extension',
      returns: 'IModelDocExtension',
    });
    expect(idx.exact('SolidWorks.Interop.sldworks.IFeatureManager.FeatureFillet3')).toHaveLength(1);
    expect(idx.members('IFeatureManager').map((m) => m.name)).toEqual(['FeatureExtrusion3', 'FeatureFillet3']);
  });

  it('keyword search ranks names over prose', () => {
    expect(idx.search('fillet feature')[0].name).toBe('FeatureFillet3');
  });

  it('injects docs only for unambiguous names in a message', () => {
    expect(relatedDocs(idx, 'use FeatureExtrusion3 to extrude it')).toMatch(
      /### IFeatureManager\.FeatureExtrusion3[\s\S]*Depth in meters/,
    );
    expect(relatedDocs(idx, 'just a sentence')).toBe('');
  });

  it('suggests the real members for "no such member" errors', () => {
    const hint = missingMemberHints(
      idx,
      "error CS1061: 'IFeatureManager' does not contain a definition for 'FeatureExtrude3'",
    );
    expect(hint).toMatch(
      /IFeatureManager has no member "FeatureExtrude3"[\s\S]*- IFeatureManager\.FeatureExtrusion3\(/,
    );
  });

  it('reads JSON lines and markdown notes too', () => {
    const j = parseJsonDocs(
      '{"name":"Api.Do","signature":"int Api.Do(string s)","summary":"does","params":{"s":"input"}}\n',
      'x.jsonl',
    );
    expect(j[0]).toMatchObject({ key: 'Api.Do', type: 'Api', params: [['s', 'input']] });
    const m = parseMarkdownDocs('# Notes\nintro\n## Api.Run(x)\nRuns x.\n', 'n.md');
    expect(m.map((e) => e.key)).toEqual(['Notes', 'Api.Run']);
    expect(cleanXml('a <paramref name="b"/> &lt;c&gt;')).toBe('a b <c>');
  });
});

describe('edits for small models', () => {
  it('applies several edits atomically', async () => {
    const d = tempDir('code');
    writeFileSync(join(d, 'a.ts'), 'const a = 1;\nconst b = 2;\nconst c = 3;\n');
    const ok = await editFileTool.run(
      {
        path: 'a.ts',
        edits: [
          { old_string: 'a = 1', new_string: 'a = 10' },
          { old_string: 'c = 3', new_string: 'c = 30' },
        ],
      } as never,
      toolCtx(d) as never,
    );
    expect(readFileSync(join(d, 'a.ts'), 'utf8')).toBe('const a = 10;\nconst b = 2;\nconst c = 30;\n');
    expect((ok as { output: string }).output).toMatch(
      /2 replacements[\s\S]*Lines 2-4 now read:\n {4}2 {2}const b = 2;\n {4}3 {2}const c = 30;/,
    );

    const bad = (await editFileTool.run(
      {
        path: 'a.ts',
        edits: [
          { old_string: 'b = 2', new_string: 'b = 20' },
          { old_string: 'zzz', new_string: 'y' },
        ],
      } as never,
      toolCtx(d) as never,
    )) as { output: string; isError: boolean };
    expect(bad.isError).toBe(true);
    expect(bad.output).toMatch(/Edit 2 of 2[\s\S]*No edits were applied/);
    expect(readFileSync(join(d, 'a.ts'), 'utf8')).toContain('b = 2;');
  });

  it('shows the closest text when old_string does not match', async () => {
    const text = 'function a() {\n  const total = price * qty;\n  return total;\n}\n';
    expect(closestRegion(text, '  const total = price * quantity;\n  return total;')).toBe(
      '    1  function a() {\n    2    const total = price * qty;\n    3    return total;\n    4  }',
    );
    const d = tempDir('code');
    writeFileSync(join(d, 'a.js'), text);
    const r = (await editFileTool.run(
      { path: 'a.js', old_string: 'const total = price * quantity;', new_string: 'x' } as never,
      toolCtx(d) as never,
    )) as { output: string };
    // A file this short is shown whole (see edit-shapes.test.ts).
    expect(r.output).toMatch(/whole file is:\n[\s\S]*2 {4}const total = price \* qty;/);
  });

  it('rejects placeholder code and whole-file rewrites', async () => {
    expect(lazyPlaceholder('a\n  // ... existing code ...\nb')).toBe('// ... existing code ...');
    expect(lazyPlaceholder('# rest of the code unchanged')).toBeTruthy();
    expect(lazyPlaceholder('const xs = [...a, ...b];\n// TODO: handle errors')).toBeUndefined();
    expect(lazyPlaceholder('// ... existing code ...', '// ... existing code ...')).toBeUndefined();

    const d = tempDir('code');
    writeFileSync(join(d, 'big.ts'), Array.from({ length: 60 }, (_, i) => `line ${i}`).join('\n'));
    const r = (await writeFileTool.run({ path: 'big.ts', content: 'tiny' } as never, toolCtx(d) as never)) as {
      output: string;
      isError: boolean;
    };
    expect(r.isError).toBe(true);
    expect(r.output).toMatch(/use edit_file/);
    const small = (await writeFileTool.run({ path: 'new.ts', content: 'x' } as never, toolCtx(d) as never)) as {
      isError?: boolean;
    };
    expect(small.isError).toBeFalsy();
  });

  it('recovers SEARCH/REPLACE blocks', () => {
    const r = extractEditBlocks(
      'Here:\n\n`src/a.py`\n```python\n<<<<<<< SEARCH\nx = 1\n=======\nx = 2\n>>>>>>> REPLACE\n```\nDone.',
    );
    expect(r.calls).toEqual([
      {
        function: { name: 'edit_file', arguments: { path: 'src/a.py', old_string: 'x = 1\n', new_string: 'x = 2\n' } },
      },
    ]);
    expect(r.rest).toBe('Here:\n\n`src/a.py`\n\nDone.');
  });
});

describe('check output', () => {
  it('condenses long build output to the diagnostics and the tail', () => {
    const noise = Array.from({ length: 400 }, (_, i) => `   Compiling crate${i} v1.0`).join('\n');
    const out = `${noise}\nsrc/main.rs:3:5: error[E0425]: cannot find value \`x\` in this scope\n${'ok line\n'.repeat(300)}error: could not compile \`app\``;
    const c = condenseOutput(out, 2000);
    expect(c.length).toBeLessThanOrEqual(2000);
    expect(c).toContain('src/main.rs:3:5: error[E0425]');
    expect(c).toContain('could not compile');
    expect(c).not.toContain('Compiling crate1 ');
  });
});

describe('parseMarkdownDocs fences', () => {
  it('ignores headings inside fenced code and still splits on those outside', () => {
    const md = [
      '## IModelDoc2.SaveAs3',
      'Saves the document.',
      '```python',
      '# Save next to the original',
      'doc.SaveAs3(path, 0, 2)',
      '```',
      'Returns 0 on success.',
      '## Other.Thing',
      '~~~sh',
      '## not a heading',
      '~~~',
    ].join('\n');
    const entries = parseMarkdownDocs(md, 'notes.md');
    expect(entries.map((e) => e.key)).toEqual(['IModelDoc2.SaveAs3', 'Other.Thing']);
    expect(entries[0].summary).toContain('Returns 0 on success.');
    expect(entries[0].summary).toContain('# Save next to the original');
  });
});

describe('code_nav cards', () => {
  type Card = { output: string; summary?: string; card?: unknown };
  const at = (file: string, line: number, start: number, end: number) => ({
    uri: pathToFileURL(file).href,
    range: { start: { line, character: start }, end: { line, character: end } },
  });
  const project = () => {
    const d = tempDir('nav-card');
    writeFileSync(join(d, 'a.ts'), 'export function parseThing() {}\n  const é = parseThing();\nparse();\n');
    writeFileSync(join(d, 'secret.ts'), 'parseThing();\n');
    return d;
  };
  const server = (answers: Record<string, unknown>, diagnostics?: unknown[]) =>
    vi.mocked(lspFor).mockResolvedValueOnce({
      started: 0,
      sync: (p: string) => pathToFileURL(p).href,
      request: async (method: string) => answers[method],
      diagnostics: async () => diagnostics,
    } as unknown as LspClient);
  const nav = (d: string, args: object, ctx: object = {}) =>
    codeNavTool.run(args as never, { ...toolCtx(d), ...ctx } as never) as Promise<Card>;
  const covered = { readBlocked: (_tool: string, abs: string) => abs.endsWith('secret.ts') };

  it('cards the references, highlighting the symbol and leaving covered files out of the count', async () => {
    const d = project();
    const a = join(d, 'a.ts');
    server({
      'textDocument/references': [
        at(a, 1, 12, 22),
        at(join(d, 'secret.ts'), 0, 0, 10),
        at(a, 2, 0, 5),
        at('/elsewhere/lib.ts', 4, 0, 10),
      ],
    });
    const r = await nav(d, { action: 'references', symbol: 'parseThing', path: 'a.ts' }, covered);
    expect(r.output.split('\n').slice(0, 3)).toEqual([
      'a.ts:2: const é = parseThing();',
      'a.ts:3: parse();',
      '/elsewhere/lib.ts:5',
    ]);
    expect(r.summary).toBe('3 locations');
    expect(r.card).toEqual({
      kind: 'matches',
      query: 'parseThing',
      files: [
        {
          path: 'a.ts',
          hits: [
            { line: 2, text: 'const é = parseThing();', spans: [[10, 20]] },
            // The range here does not cover the symbol, so it is not highlighted.
            { line: 3, text: 'parse();' },
          ],
        },
        { path: '/elsewhere/lib.ts', hits: [{ line: 5, text: '' }] },
      ],
      total: 3,
    });
  });

  it.each(['definition', 'implementations'])('cards a %s', async (action) => {
    const d = project();
    const method = action === 'definition' ? 'textDocument/definition' : 'textDocument/implementation';
    server({ [method]: [at(join(d, 'a.ts'), 0, 16, 26)] });
    const r = await nav(d, { action, symbol: 'parseThing', path: 'a.ts' });
    expect(r.card).toMatchObject({
      total: 1,
      files: [{ path: 'a.ts', hits: [{ line: 1, spans: [[16, 26]] }] }],
    });
  });

  it('highlights what the text search matched, not the length of the name it was given', async () => {
    const d = tempDir('nav-optional');
    writeFileSync(join(d, 'a.ts'), 'name: string;\n');
    const config = structuredClone(DEFAULTS);
    config.lsp = { ts: 'off' };
    const r = await nav(d, { action: 'references', symbol: 'name?', path: 'a.ts' }, { config });
    expect(r.card).toMatchObject({ files: [{ hits: [{ text: 'name: string;', spans: [[0, 4]] }] }] });
  });

  it('says its total is not complete when the text search skipped a file as too long', async () => {
    const d = project();
    writeFileSync(join(d, 'long.ts'), 'parseThing();\n'.repeat(20_001));
    const config = structuredClone(DEFAULTS);
    config.lsp = { ts: 'off' };
    const r = await nav(d, { action: 'references', symbol: 'parseThing' }, { config });
    expect(r.card).toMatchObject({ partial: true });
    expect(r.output).not.toContain('long.ts');
  });

  it('keeps its total complete when the file too long to search is one the rules cover', async () => {
    const d = project();
    writeFileSync(join(d, 'secret.ts'), 'parseThing();\n'.repeat(20_001));
    const config = structuredClone(DEFAULTS);
    config.lsp = { ts: 'off' };
    const args = { action: 'references', symbol: 'parseThing' };
    const r = await nav(d, args, { config, ...covered });
    expect(r.card).not.toHaveProperty('partial');
    expect(r.output).not.toContain('left out');
  });

  it('counts the locations past the sixtieth', async () => {
    const d = project();
    server({ 'textDocument/references': Array.from({ length: 70 }, () => at(join(d, 'a.ts'), 0, 16, 26)) });
    const r = await nav(d, { action: 'references', symbol: 'parseThing', path: 'a.ts' });
    expect(r.output).toContain('… 10 more');
    expect(r.card).toMatchObject({ total: 70, more: 10 });
  });

  it('cards the definitions and text matches found without a language server', async () => {
    const d = project();
    const config = structuredClone(DEFAULTS);
    config.lsp = { ts: 'off' };
    const definition = await nav(d, { action: 'definition', symbol: 'parseThing' }, { config });
    expect(definition.card).toMatchObject({
      query: 'parseThing',
      total: 1,
      files: [{ path: 'a.ts', hits: [{ line: 1, text: 'function parseThing()' }] }],
    });
    const references = await nav(d, { action: 'references', symbol: 'parseThing' }, { config, ...covered });
    expect(references.card).toMatchObject({
      total: 2,
      files: [{ path: 'a.ts', hits: [{ spans: [[16, 26]] }, { spans: [[10, 20]] }] }],
    });
    expect(JSON.stringify(references.card)).not.toContain('secret');
  });

  it('cards the errors and warnings the text lists, and neither notes nor hints', async () => {
    const d = project();
    const problem = (line: number, severity: number | undefined, message: string, extra = {}) => ({
      range: { start: { line, character: 2 }, end: { line, character: 3 } },
      severity,
      message,
      ...extra,
    });
    server({}, [
      problem(4, 2, 'unused'),
      problem(1, undefined, 'no such\nname', { source: 'ts', code: 2304 }),
      problem(2, 3, 'a note'),
      problem(3, 4, 'a hint'),
    ]);
    const r = await nav(d, { action: 'diagnostics', path: join(d, 'a.ts') });
    const file = r.output.split(':')[0];
    expect(r.output).toBe(`${file}:2:3: error ts 2304: no such name\n${file}:5:3: warning: unused`);
    expect(r.summary).toBe('1 error');
    expect(r.card).toEqual({
      kind: 'problems',
      items: [
        { file, line: 2, column: 3, severity: 'error', message: 'no such name', code: 'ts 2304' },
        { file, line: 5, column: 3, severity: 'warning', message: 'unused' },
      ],
    });
  });

  it('counts the problems past the fortieth, and cards none when the file is clean', async () => {
    const d = project();
    const one = { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, message: 'bad' };
    server(
      {},
      Array.from({ length: 45 }, () => one),
    );
    const many = await nav(d, { action: 'diagnostics', path: 'a.ts' });
    expect(many.card).toMatchObject({ more: 5 });
    server({}, [{ ...one, severity: 3 }]);
    const clean = await nav(d, { action: 'diagnostics', path: 'a.ts' });
    expect(clean.summary).toBe('clean');
    expect(clean.card).toBeUndefined();
  });
});

describe('diagnostics text', () => {
  it.each([
    ['', 'a.ts:1:1: error ts : m'],
    [null, 'a.ts:1:1: error ts null: m'],
    [undefined, 'a.ts:1:1: error ts: m'],
  ])('keeps the text of a code of %j as it was', (code, line) => {
    const range = { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } };
    const diagnostic = { range, message: 'm', source: 'ts', code } as unknown as Diagnostic;
    expect(formatDiagnostics('a.ts', [diagnostic])).toBe(line);
  });

  it('leaves an empty or null code out of the card', () => {
    const range = { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } };
    for (const code of ['', null])
      expect(diagnosticCode({ range, message: 'm', source: 'ts', code } as unknown as Diagnostic)).toBe('ts');
  });
});
