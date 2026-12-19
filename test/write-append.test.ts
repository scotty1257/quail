import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULTS } from '../src/config';
import { writeFileTool } from '../src/tools/edit';
import { stubHome, tempDir, toolCtx } from './helpers';

type Result = { output: string; isError?: boolean; summary?: string };
const run = async (args: object, cwd: string, config = structuredClone(DEFAULTS)) =>
  (await writeFileTool.run(args as never, toolCtx(cwd, config) as never)) as Result;
const ask = (args: object, cwd: string) => writeFileTool.alwaysAsk?.(args as never, toolCtx(cwd) as never);

let home: string;
let proj: string;
beforeEach(() => {
  home = tempDir('home');
  stubHome(home);
  proj = tempDir('proj');
});
afterEach(() => vi.unstubAllEnvs());

describe('write_file with append', () => {
  it('appends content to an existing file', async () => {
    writeFileSync(join(proj, 'a.txt'), 'one\n');
    const r = await run({ path: 'a.txt', content: 'two\n', append: true }, proj);
    expect(r.isError).toBeFalsy();
    expect(readFileSync(join(proj, 'a.txt'), 'utf8')).toBe('one\ntwo\n');
    expect(r.output).toBe('Appended 1 line to a.txt (now 2 lines).');
  });

  it('creates the file when it is missing', async () => {
    const r = await run({ path: 'new/b.txt', content: 'first\nsecond\n', append: true }, proj);
    expect(r.isError).toBeFalsy();
    expect(readFileSync(join(proj, 'new', 'b.txt'), 'utf8')).toBe('first\nsecond\n');
    expect(r.output).toBe('Appended 2 lines to new/b.txt (now 2 lines).');
  });

  it('starts the appended part on a new line when the file does not end with one', async () => {
    writeFileSync(join(proj, 'a.txt'), 'one');
    await run({ path: 'a.txt', content: 'two\n', append: true }, proj);
    expect(readFileSync(join(proj, 'a.txt'), 'utf8')).toBe('one\ntwo\n');
  });

  it('keeps a CRLF file CRLF', async () => {
    writeFileSync(join(proj, 'a.txt'), 'one\r\n');
    await run({ path: 'a.txt', content: 'two\nthree\n', append: true }, proj);
    expect(readFileSync(join(proj, 'a.txt'), 'utf8')).toBe('one\r\ntwo\r\nthree\r\n');
  });

  it('append is allowed past edits.maxRewriteLines', async () => {
    const big = Array.from({ length: 500 }, (_, i) => `line ${i + 1}`).join('\n');
    writeFileSync(join(proj, 'big.txt'), `${big}\n`);
    const config = structuredClone(DEFAULTS);
    config.edits.maxRewriteLines = 100;
    // A plain write is refused, as before.
    expect((await run({ path: 'big.txt', content: 'x\n' }, proj, config)).isError).toBe(true);
    const r = await run({ path: 'big.txt', content: 'line 501\n', append: true }, proj, config);
    expect(r.isError).toBeFalsy();
    expect(r.output).toBe('Appended 1 line to big.txt (now 501 lines).');
    expect(readFileSync(join(proj, 'big.txt'), 'utf8')).toBe(`${big}\nline 501\n`);
  });

  it('append still rejects a placeholder', async () => {
    writeFileSync(join(proj, 'a.ts'), 'const a = 1;\n');
    const r = await run({ path: 'a.ts', content: '// ... existing code ...\nconst b = 2;\n', append: true }, proj);
    expect(r.isError).toBe(true);
    expect(r.summary).toBe('placeholder rejected');
    expect(readFileSync(join(proj, 'a.ts'), 'utf8')).toBe('const a = 1;\n');
  });

  it('append asks for a protected path with the same reason as a plain write', () => {
    const path = join(home, '.gitconfig');
    const plain = ask({ path, content: '[alias]\n' }, proj);
    expect(plain).toBeTruthy();
    expect(ask({ path, content: '[alias]\n', append: true }, proj)).toBe(plain);
  });

  it('append asks for a path outside the project with the same reason as a plain write', () => {
    const path = join(tempDir('outside'), 'notes.txt');
    const plain = ask({ path, content: 'x\n' }, proj);
    expect(plain).toMatch(/outside the project/);
    expect(ask({ path, content: 'x\n', append: true }, proj)).toBe(plain);
  });

  it('preview shows only the appended lines as added', async () => {
    writeFileSync(join(proj, 'a.txt'), 'one\ntwo\nthree\n');
    const text = await writeFileTool.preview?.(
      { path: 'a.txt', content: 'four\nfive\n', append: true } as never,
      toolCtx(proj) as never,
    );
    const lines = stripVTControlCharacters(text ?? '').split('\n');
    expect(lines.filter((l) => /^\s*\d+ \+ /.test(l)).map((l) => l.replace(/^\s*\d+ \+ /, ''))).toEqual([
      'four',
      'five',
    ]);
    expect(lines.some((l) => /^\s*\d+ - /.test(l))).toBe(false);
    expect(readFileSync(join(proj, 'a.txt'), 'utf8')).toBe('one\ntwo\nthree\n');
  });
});
