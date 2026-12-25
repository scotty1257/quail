import { existsSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stubHome, tempDir, toolCtx } from './helpers';

/** Runs once, as a write begins: after the file was read and before the new one takes its place. */
const race = vi.hoisted(() => ({ asWritten: undefined as undefined | (() => void) }));
vi.mock('node:fs/promises', async (original) => {
  const real = await original<typeof import('node:fs/promises')>();
  return {
    ...real,
    mkdir: async (...args: Parameters<typeof real.mkdir>) => {
      const then = race.asWritten;
      race.asWritten = undefined;
      then?.();
      return real.mkdir(...args);
    },
  };
});

const { editFileTool, undoLast, writeFileTool, writeOwnerFile } = await import('../src/tools/edit');

type Tool = { run: (a: never, c: never) => Promise<unknown> };
type Result = { output: string; isError?: boolean; summary?: string };
const run = async (tool: Tool, args: object, cwd: string) =>
  (await tool.run(args as never, toolCtx(cwd) as never)) as Result;

beforeEach(async () => {
  stubHome(tempDir('home'));
  while (await undoLast('')); // the undo stack is shared by every test in the file
});
afterEach(() => vi.unstubAllEnvs());

const SAVED = 'saved from the editor\n';
const edit = { path: 'a.txt', old_string: 'one', new_string: 'two' };

describe('a file changed in the instant before quail replaces it (#500)', () => {
  it.each([
    ['edit_file', editFileTool, edit],
    ['write_file', writeFileTool, { path: 'a.txt', content: 'two\n' }],
    ['write_file with append', writeFileTool, { path: 'a.txt', content: 'two\n', append: true }],
    ['write_file of a new file', writeFileTool, { path: 'new.txt', content: 'two\n' }],
  ])('%s leaves it as it was saved, and tells the model to read it again', async (_, tool, args) => {
    const proj = tempDir('proj');
    writeFileSync(join(proj, 'a.txt'), 'one\n');
    race.asWritten = () => writeFileSync(join(proj, args.path), SAVED);
    const r = await run(tool, args, proj);
    expect(readFileSync(join(proj, args.path), 'utf8')).toBe(SAVED);
    expect(r).toEqual({
      output: `${args.path} changed outside quail just now, so quail left it alone: writing it would overwrite that change. Read it again, then change what is there now.`,
      isError: true,
      summary: 'changed outside quail',
    });
    // Nothing was made, so there is nothing to undo and nothing left over.
    expect(await undoLast('')).toBeUndefined();
    expect(readdirSync(proj).filter((f) => f.endsWith('.quail-tmp'))).toEqual([]);
    // The next try works on what is there.
    expect((await run(tool, { ...args, old_string: 'saved', content: 'x\n' }, proj)).isError).toBeUndefined();
  });

  it('a file deleted meanwhile is not made again', async () => {
    const proj = tempDir('proj');
    writeFileSync(join(proj, 'a.txt'), 'one\n');
    race.asWritten = () => unlinkSync(join(proj, 'a.txt'));
    expect((await run(editFileTool, edit, proj)).isError).toBe(true);
    expect(existsSync(join(proj, 'a.txt'))).toBe(false);
  });

  it('a file that was only saved again with the same words is changed', async () => {
    const proj = tempDir('proj');
    writeFileSync(join(proj, 'a.txt'), 'one\n');
    race.asWritten = () => writeFileSync(join(proj, 'a.txt'), 'one\n');
    expect((await run(editFileTool, edit, proj)).isError).toBeUndefined();
    expect(readFileSync(join(proj, 'a.txt'), 'utf8')).toBe('two\n');
  });

  it('a file the owner chose to overwrite is not, when it is no longer the one it was', async () => {
    const file = join(tempDir('proj'), 'a.html');
    writeFileSync(file, 'one\n');
    const asked = await writeOwnerFile('', file, Buffer.from('two\n'));
    const replaces = 'exists' in asked ? asked.exists : undefined;
    race.asWritten = () => writeFileSync(file, SAVED);
    await expect(writeOwnerFile('', file, Buffer.from('two\n'), { replaces })).rejects.toThrow(
      'changed outside quail just now',
    );
    expect(readFileSync(file, 'utf8')).toBe(SAVED);
    expect(await undoLast('')).toBeUndefined();
  });
});
