import { readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEFAULTS } from '../src/config';
import { editFileTool, writeFileTool } from '../src/tools/edit';
import { readFileTool, splitLineSuffix } from '../src/tools/fs';
import type { ToolContext, ToolResult } from '../src/tools/registry';
import { tempDir, toolCtx } from './helpers';

describe('splitLineSuffix', () => {
  // grep output, compiler errors and tracebacks give locations as path:line or path:line:column.
  it('turns path:line into the path and an offset ten lines above the line', () => {
    expect(splitLineSuffix({ path: 'a.ts:42' })).toEqual({ path: 'a.ts', offset: 32 });
  });

  it('drops a column number too', () => {
    expect(splitLineSuffix({ path: 'a.ts:3:5' })).toEqual({ path: 'a.ts', offset: 1 });
  });

  it('keeps an offset the model gave explicitly', () => {
    const args = { path: 'a.ts:42', offset: 5 };
    expect(splitLineSuffix(args)).toEqual({ path: 'a.ts:42', offset: 5 });
  });

  it('leaves a plain path alone', () => {
    expect(splitLineSuffix({ path: 'a.ts' })).toEqual({ path: 'a.ts' });
  });

  it('leaves a Windows drive path alone', () => {
    expect(splitLineSuffix({ path: 'C:\\x\\a.ts' })).toEqual({ path: 'C:\\x\\a.ts' });
  });
});

describe('read_file with a line suffix', () => {
  it('reads the file from ten lines above the named line', async () => {
    const d = tempDir('read-line-suffix');
    writeFileSync(join(d, 'f.txt'), Array.from({ length: 60 }, (_, i) => `line ${i + 1}`).join('\n'));
    const args = splitLineSuffix({ path: 'f.txt:42' }) as never;
    const ctx = { cwd: d, config: structuredClone(DEFAULTS), signal: new AbortController().signal };
    const r = (await readFileTool.run(args, ctx as never)) as ToolResult;
    expect(r.output.split('\n')[0].startsWith('32')).toBe(true);
  });

  // A stale stack trace names a line the file no longer has: the answer names that line, not the offset ten above it.
  it('names the line the location named when the file is shorter than that', async () => {
    const d = tempDir('read-line-suffix');
    writeFileSync(join(d, 'big.txt'), Array.from({ length: 1200 }, (_, i) => `line ${i + 1}`).join('\n'));
    const ctx = { cwd: d, config: structuredClone(DEFAULTS), signal: new AbortController().signal };
    const args = splitLineSuffix({ path: 'big.txt:1300' });
    expect(args).toEqual({ path: 'big.txt', offset: 1290 });
    const r = (await readFileTool.run(args as never, ctx as never)) as ToolResult;
    expect(r.output).toBe('big.txt has 1200 lines, so there is nothing at line 1300. Read it from an earlier offset.');
    // An explicit offset is the line the model asked for.
    const direct = (await readFileTool.run({ path: 'big.txt', offset: 1290 } as never, ctx as never)) as ToolResult;
    expect(direct.output).toMatch(/nothing at line 1290\./);
  });
});

describe('edit_file and write_file with a line suffix', () => {
  /** A project holding data.txt, and what the two tools say of a path in it. */
  function project(ctx: Partial<ToolContext> = {}) {
    const dir = tempDir('line-suffix');
    writeFileSync(join(dir, 'data.txt'), 'a\nb\n');
    const context: ToolContext = { ...toolCtx(dir), readBlocked: () => false, ...ctx };
    return {
      dir,
      edit: async (path: string) =>
        ((await editFileTool.run({ path, old_string: 'b', new_string: 'c' }, context)) as ToolResult).output,
      refusal: async (path: string, append?: boolean) =>
        (await writeFileTool.refusal?.({ path, content: 'c\n', append }, context))?.output,
    };
  }

  it.each(['data.txt:2', 'data.txt:12:5'])('names the file that is there for %s', async (path) => {
    const p = project();
    expect(await p.edit(path)).toBe(
      `File not found: ${path}. That is a place in data.txt: call edit_file with data.txt as path.`,
    );
    for (const append of [false, true])
      expect(await p.refusal(path, append)).toBe(
        `${path} is a place in data.txt, so no new file was made. Change data.txt with edit_file, giving data.txt as path.`,
      );
    expect(readdirSync(p.dir)).toEqual(['data.txt']);
  });

  it('lets such a file be written when the name before the number is not a file, or it is there already', async () => {
    const p = project();
    writeFileSync(join(p.dir, 'data.txt:7'), '');
    for (const path of ['notes 12:30', 'data.txt:7', 'data.txt']) {
      const said = await p.refusal(path);
      expect(said ?? '').not.toContain('is a place in');
    }
  });

  it('does not tell that a file is there which the rules keep from read_file', async () => {
    const p = project({ readBlocked: () => true });
    expect(await p.edit('data.txt:2')).not.toContain('a place in');
    expect(await p.refusal('data.txt:2')).toBeUndefined();
  });
});
