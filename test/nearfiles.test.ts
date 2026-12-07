import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { editFileTool } from '../src/tools/edit';
import { readFileTool } from '../src/tools/fs';
import { similarFiles } from '../src/tools/nearfiles';
import type { ToolResult } from '../src/tools/registry';
import { realTempDir, toolCtx } from './helpers';

describe('similarFiles', () => {
  it('lists files with the same basename shortest path first', () => {
    expect(
      similarFiles('src/utils.ts', ['src/lib/utils.ts', 'test/utils.ts', 'a/b/c/utils.ts', 'src/main.ts']),
    ).toEqual(['test/utils.ts', 'a/b/c/utils.ts', 'src/lib/utils.ts']);
  });

  it('never suggests the wanted path itself', () => {
    expect(similarFiles('src/utils.ts', ['src/utils.ts'])).toEqual([]);
  });

  it('suggests a typo in the basename from the same directory', () => {
    expect(similarFiles('src/utlis.ts', ['src/utils.ts', 'src/other.ts'])).toEqual(['src/utils.ts']);
  });

  it('ignores a near basename in another directory', () => {
    expect(similarFiles('src/utlis.ts', ['test/utils.ts'])).toEqual([]);
    expect(similarFiles('src/utlis.ts', ['lib/utils.ts'])).toEqual([]);
  });

  it('returns nothing when no file matches', () => {
    expect(similarFiles('src/widget.ts', ['src/main.ts', 'README.md'])).toEqual([]);
  });

  it('respects the limit and does not repeat a file', () => {
    const files = ['a/x.ts', 'b/x.ts', 'c/x.ts', 'd/x.ts', 'e/x.ts', 'f/x.ts'];
    expect(similarFiles('src/x.ts', files)).toHaveLength(5);
    expect(similarFiles('src/x.ts', files, 2)).toEqual(['a/x.ts', 'b/x.ts']);
    expect(similarFiles('src/x.ts', ['src/x.tz', 'src/x.tz'])).toEqual(['src/x.tz']);
  });
});

describe('not-found hints from read_file and edit_file', () => {
  const setup = () => {
    const cwd = realTempDir('nearfiles');
    mkdirSync(join(cwd, 'src/lib'), { recursive: true });
    mkdirSync(join(cwd, 'test'), { recursive: true });
    writeFileSync(join(cwd, 'src/lib/utils.ts'), 'export const a = 1;\n');
    writeFileSync(join(cwd, 'test/utils.ts'), 'export const b = 2;\n');
    return cwd;
  };

  it('read_file names the project files with the same name', async () => {
    const cwd = setup();
    const r = (await readFileTool.run({ path: 'src/utils.ts' }, toolCtx(cwd) as never)) as ToolResult;
    expect(r.isError).toBe(true);
    expect(r.output).toContain('File not found: src/utils.ts. Did you mean: ');
    expect(r.output).toContain('src/lib/utils.ts');
    expect(r.output).toContain('test/utils.ts');
  });

  it('read_file leaves out files that deny or ask rules cover', async () => {
    const cwd = setup();
    const ctx = { ...toolCtx(cwd), readBlocked: (_tool: string, abs: string) => abs.endsWith('lib/utils.ts') };
    const r = (await readFileTool.run({ path: 'src/utils.ts' }, ctx as never)) as ToolResult;
    expect(r.output).toContain('test/utils.ts');
    expect(r.output).not.toContain('lib/utils.ts');
  });

  it('edit_file names the project files and keeps the write_file hint', async () => {
    const cwd = setup();
    const args = { path: 'src/utils.ts', old_string: 'a', new_string: 'b' };
    const r = (await editFileTool.run(args as never, toolCtx(cwd) as never)) as ToolResult;
    expect(r.isError).toBe(true);
    expect(r.output).toContain('src/lib/utils.ts');
    expect(r.output).toContain('Use write_file');
    expect(r.output.indexOf('Did you mean')).toBeLessThan(r.output.indexOf('Use write_file'));
  });

  it('suggests nothing for a path outside the project', async () => {
    const cwd = setup();
    const r = (await readFileTool.run(
      { path: '/nonexistent/elsewhere/utils.ts' },
      toolCtx(cwd) as never,
    )) as ToolResult;
    expect(r.output).toBe('File not found: /nonexistent/elsewhere/utils.ts.');
  });
});
