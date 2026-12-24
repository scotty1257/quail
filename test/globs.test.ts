import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { grepTool, listDirTool } from '../src/tools/fs';
import { rgGlobs, splitGlobs, writtenOut } from '../src/tools/globs';
import type { ToolResult } from '../src/tools/registry';
import { realTempDir, toolCtx } from './helpers';

/** These cases are about ripgrep's behaviour; without rg, grep uses its own walk (CI's ubuntu image has no rg). */
const hasRg = spawnSync('rg', ['--version']).status === 0;

/** A git project with "needle" in each of `files`. */
function project(...files: string[]) {
  const dir = realTempDir('globs');
  mkdirSync(join(dir, '.git'));
  for (const f of files) {
    mkdirSync(dirname(join(dir, f)), { recursive: true });
    writeFileSync(join(dir, f), 'needle\n');
  }
  return dir;
}

type Ctx = Record<string, unknown>;
const grep = async (dir: string, args: Record<string, unknown>, ctx: Ctx = {}) =>
  (await grepTool.run({ pattern: 'needle', ...args } as never, { ...toolCtx(dir), ...ctx } as never)) as ToolResult;
const list = async (dir: string, args: Record<string, unknown>, ctx: Ctx = {}) =>
  (await listDirTool.run(args as never, { ...toolCtx(dir), ...ctx } as never)) as ToolResult;

/** The files with a match, sorted. */
const found = async (dir: string, args: Record<string, unknown>) =>
  (await grep(dir, args)).output
    .split('\n')
    .map((l) => l.replace(/:\d+:needle$/, ''))
    .sort();

describe('splitGlobs', () => {
  it.each([
    ['*.ts', ['*.ts']],
    ['*.{ts,tsx}', ['*.{ts,tsx}']],
    ['*.@(ts|tsx)', ['*.@(ts|tsx)']],
    ['*.ts,*.tsx', ['*.ts,*.tsx', '*.ts', '*.tsx']],
    ['*.ts, *.{js,jsx}', ['*.ts, *.{js,jsx}', '*.ts', '*.{js,jsx}']],
    ['*.ts|*.tsx', ['*.ts|*.tsx', '*.ts', '*.tsx']],
    ['*.ts  !*.test.ts', ['*.ts  !*.test.ts', '*.ts', '!*.test.ts']],
    ['My Notes/*.md', ['My Notes/*.md']],
    ['', []],
  ])('splits %j', (text, parts) => {
    expect(splitGlobs(text)).toEqual(parts);
  });
});

describe('writtenOut', () => {
  it.each([
    ['src/*.ts', ['src/*.ts']],
    ['{a,b}/*', ['a/*', 'b/*']],
    ['{,x}/etc/*', ['/etc/*', 'x/etc/*']],
    ['{a,{b,c}}{1,2}', ['a1', 'a2', 'b1', 'b2', 'c1', 'c2']],
    ['{a/*', ['{a/*']],
  ])('gives each pattern %j stands for', (pattern, all) => {
    expect([...new Set(writtenOut(pattern))].sort()).toEqual(all);
  });

  it('gives up on a pattern that stands for very many', () => {
    expect(writtenOut('{a,b}'.repeat(40))).toBeUndefined();
  });
});

describe('rgGlobs', () => {
  it('reads a glob with a folder in it from the searched folder too, whose name can hold brackets', () => {
    expect(rgGlobs('utils/*.ts', '/p', '/p/src')).toEqual(['utils/*.ts', 'src/utils/*.ts']);
    expect(rgGlobs('!a/*.ts', '/p', '/p/app/[id]')).toEqual(['!a/*.ts', '!app/\\[id\\]/a/*.ts']);
    expect(rgGlobs('utils/*.ts', '/p', '/p')).toEqual(['utils/*.ts']);
    expect(rgGlobs('*.ts', '/p', '/p/src')).toEqual(['*.ts']);
    expect(rgGlobs('**/a/*.ts', '/p', '/p/src')).toEqual(['**/a/*.ts']);
  });
});

describe.skipIf(!hasRg)('grep with a glob as models write it (#366)', () => {
  const files = ['src/utils/a.ts', 'src/b.tsx', 'c.py'];

  it.each([
    ['*.ts,*.tsx', ['src/b.tsx', 'src/utils/a.ts']],
    ['*.ts, *.tsx', ['src/b.tsx', 'src/utils/a.ts']],
    ['*.ts *.tsx', ['src/b.tsx', 'src/utils/a.ts']],
    ['*.ts|*.tsx', ['src/b.tsx', 'src/utils/a.ts']],
    ['*.{ts,tsx}', ['src/b.tsx', 'src/utils/a.ts']],
    ['*.{ts,tsx},!a.*', ['src/b.tsx']],
    ['!a.*,*.{ts,tsx}', ['src/b.tsx']],
    ['.ts', ['src/utils/a.ts']],
    ['./src/**/*.ts', ['src/utils/a.ts']],
    ['DIR/src/**/*.ts', ['src/utils/a.ts']],
  ])('searches the files it means: %s', async (glob, expected) => {
    const dir = project(...files);
    expect(await found(dir, { glob: glob.replace('DIR', dir) })).toEqual(expected);
  });

  it('reads it from path as well as from the project', async () => {
    const dir = project(...files, 'app/[id]/x/p.ts');
    for (const glob of ['utils/*.ts', './utils/*.ts', 'src/utils/*.ts', 'src/**/*.ts'])
      expect(await found(dir, { path: 'src', glob })).toEqual(['src/utils/a.ts']);
    expect(await found(dir, { path: 'app/[id]', glob: 'x/*.ts' })).toEqual(['app/[id]/x/p.ts']);
  });

  it('reads it from a path outside the project', async () => {
    const [dir, other] = [project('c.py'), project(...files)];
    const at = join(other, 'src/utils/a.ts');
    expect(await found(dir, { path: other, glob: 'src/utils/*.ts' })).toEqual([at]);
    expect(await found(dir, { path: join(other, 'src'), glob: 'utils/*.ts' })).toEqual([at]);
  });

  it.each(['src/', 'src', '*.rs', 'lib/**/*.ts'])('says that no file matches %s', async (glob) => {
    const r = await grep(project(...files), { glob });
    expect(r.output).toMatch(`No file matches the glob "${glob}", so nothing was searched.`);
    expect(r.output).toContain('give it as path');
    expect(r.isError).toBeFalsy();
  });

  it('says "No matches" when files matched the glob and the text is not in them', async () => {
    const r = await grep(project(...files), { pattern: 'absent', glob: '*.ts' });
    expect(r.output).toMatch(/^No matches\.\n/);
  });

  it('still leaves out files the deny rules cover', async () => {
    const dir = project(...files);
    const r = await grep(
      dir,
      { glob: '*.ts,*.tsx' },
      { readBlocked: (_: string, abs: string) => abs.endsWith('.tsx') },
    );
    expect(r.output).toContain('src/utils/a.ts:1');
    expect(r.output).not.toContain('b.tsx');
  });

  it('runs a pattern with look-around as a regex', async () => {
    const dir = project();
    writeFileSync(join(dir, 'a.ts'), 'const needle = 1;\nneedleBar\n');
    expect((await grep(dir, { pattern: 'needle(?!Bar)' })).output).toBe('a.ts:1:const needle = 1;');
    expect((await grep(dir, { pattern: '(?<=const )needle' })).output).toBe('a.ts:1:const needle = 1;');
    expect((await grep(dir, { pattern: 'const needle = (' })).output).toMatch(/^Searched as plain text/);
  });

  it('keeps what a look-around search found, and names a file that it gave up on', async () => {
    const dir = project();
    writeFileSync(join(dir, 'a.py'), 'def run(x):\n    self.go(1)\n');
    writeFileSync(join(dir, 'lock.js'), `const h = "${'3f9ab2c1'.repeat(8)}"; f(1);\n`);
    const pattern = '(\\w+\\s*)+\\((?!self)';
    const r = await grep(dir, { pattern });
    expect(r.output).toBe(
      "a.py:1:def run(x):\na.py:2:    self.go(1)\n(couldn't finish: lock.js. The pattern can match there in too many ways; write a simpler one to search it.)",
    );
    const none = await grep(dir, { pattern, glob: '*.js' });
    expect(none.output).toMatch(/^No matches\.\n.*\n\(couldn't finish: lock\.js\./);
    const covered = await grep(dir, { pattern }, { readBlocked: (_: string, abs: string) => abs.endsWith('.js') });
    expect(covered.output).not.toContain('lock.js');
  });

  it.runIf(process.getuid?.() !== 0)('says that a folder or file it was given cannot be read', async () => {
    const [dir, other] = [project('src/a.ts'), project('b.ts')];
    for (const path of [other, join(dir, 'src'), join(dir, 'src/a.ts')]) {
      chmodSync(path, 0o000);
      const r = await grep(dir, { path });
      chmodSync(path, 0o755);
      expect(r).toMatchObject({ isError: true, summary: "can't be read" });
      expect(r.output).toBe(`Couldn't read ${path}: permission denied. Nothing was searched.`);
    }
  });

  it('says that a path does not exist', async () => {
    const dir = project(...files);
    const r = await grep(dir, { path: 'src/**/*.ts' });
    expect(r).toMatchObject({ isError: true, summary: 'not found' });
    expect(r.output).toBe(
      'Not found: src/**/*.ts. Give a folder or file as path, and the pattern for file names as glob.',
    );
    expect((await grep(dir, { path: 'lib/a.ts' })).output).toBe('Not found: lib/a.ts. Did you mean: src/utils/a.ts?');
  });
});

describe('list_dir (#366)', () => {
  it('lists the files of every pattern in a list, each once', async () => {
    const dir = project('src/a.ts', 'src/b.tsx', 'c.py');
    expect((await list(dir, { pattern: '**/*.ts,**/*.tsx' })).output).toBe('src/a.ts\nsrc/b.tsx');
    expect((await list(dir, { pattern: '**/*.ts, src/*' })).output).toBe('src/a.ts\nsrc/b.tsx');
  });

  it('asks when any pattern in a list leads outside or to a secret folder', () => {
    const dir = project('a.ts');
    const ask = (args: Record<string, unknown>) => listDirTool.alwaysAsk?.(args as never, toolCtx(dir) as never);
    for (const pattern of ['*.ts,/etc/*', '*.ts|~/x/*', '*.ts *.js ../*'])
      expect(ask({ pattern }), pattern).toMatch(/reaches outside/);
    expect(ask({ path: '~', pattern: 'notes.txt,.ssh/*' })).toMatch(/SSH keys/);
    expect(ask({ pattern: '*.ts,*.tsx' })).toBeUndefined();
  });

  it('asks when a choice in braces, or a dot written as a glob, leads outside', () => {
    const [dir, other] = [project('src/a.ts'), project('secret/k.ts')];
    const ask = (pattern: string) => listDirTool.alwaysAsk?.({ pattern } as never, toolCtx(dir) as never);
    const outside = [
      `*.py {${other}/secret,src}/*`,
      `{src,${other}}/*`,
      '{,x}/etc/*',
      '{.,x}./*/*',
      '{~,src}/*',
      '[.][.]/*/*',
      '\\.\\./*/*',
    ];
    for (const pattern of outside) expect(ask(pattern), pattern).toMatch(/reaches outside/);
    expect(ask('{a,b}'.repeat(40))).toMatch(/too many/);
    const fromHome = { path: '~', pattern: '\\.ssh/*' };
    expect(listDirTool.alwaysAsk?.(fromHome as never, toolCtx(dir) as never)).toMatch(/SSH keys/);
    expect(ask('{src,lib}/*.{ts,tsx}')).toBeUndefined();
  });

  it('never lists a file outside the project, or one a deny rule covers, for a full path in braces', async () => {
    const [dir, other] = [project('src/a.ts', 'secret/k.ts'), project('secret/o.ts')];
    const readBlocked = (_: string, abs: string) => abs.includes('/secret/');
    const outside = await list(dir, { pattern: `*.py {${other}/secret,src}/*` });
    expect(outside.output).toMatch(/^src\/a\.ts\n\(1 match left out: outside/);
    expect(outside.output).not.toContain('o.ts');
    const denied = await list(dir, { pattern: `{${dir}/secret,src}/*` }, { readBlocked });
    expect(denied.output).toMatch(/^src\/a\.ts\n\(1 file left out: the user's deny or ask permission rules/);
    expect(denied.output).not.toContain('k.ts');
  });

  it('says that a folder does not exist, as an error', async () => {
    const dir = project('src/a.ts');
    expect(await list(dir, { path: 'lib' })).toMatchObject({
      output: 'Folder not found: lib.',
      isError: true,
      summary: 'not found',
    });
    expect((await list(dir, { path: 'src/**/*.ts' })).output).toBe(
      'Folder not found: src/**/*.ts. Give the folder as path and the glob as pattern.',
    );
    expect(await list(dir, { path: 'src/a.ts' })).toMatchObject({ isError: true, summary: 'is a file' });
  });
});
