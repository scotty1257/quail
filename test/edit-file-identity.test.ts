import { execFileSync } from 'node:child_process';
import { chmodSync, linkSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { editFileTool, undoLast, writeFileTool } from '../src/tools/edit';
import type { ToolResult } from '../src/tools/registry';
import { realTempDir, toolCtx } from './helpers';

/** A project holding a.md with `text`, and calls on that file in a conversation of its own. */
function project(text = 'one\n') {
  const dir = realTempDir('identity');
  const file = join(dir, 'a.md');
  writeFileSync(file, text);
  const ctx = { ...toolCtx(dir), conversation: dir } as never;
  const run = async (tool: { run(a: never, c: never): unknown }, args: Record<string, unknown>) =>
    (await tool.run({ path: 'a.md', ...args } as never, ctx)) as ToolResult;
  return { dir, file, run, undo: () => undoLast(dir), text: () => readFileSync(file, 'utf8') };
}

const CHANGES = [
  ['edit_file', editFileTool, { old_string: 'one', new_string: 'two' }],
  ['write_file', writeFileTool, { content: 'two\n' }],
  ['write_file with append', writeFileTool, { content: 'two\n', append: true }],
] as const;

const TAGS = 'com.apple.metadata:_kMDItemUserTags';
const attributes = (file: string) => execFileSync('xattr', [file], { encoding: 'utf8' });

describe.skipIf(process.platform !== 'darwin')('the Finder tags of a file (#376)', () => {
  it.each(CHANGES)('stay after %s, and after undoing it', async (_, tool, args) => {
    const p = project();
    execFileSync('xattr', ['-w', TAGS, 'Red', p.file]);
    chmodSync(p.file, 0o640);
    expect((await p.run(tool, args)).isError).toBeFalsy();
    expect(p.text()).toContain('two');
    expect(attributes(p.file)).toContain(TAGS);
    expect(statSync(p.file).mode & 0o777).toBe(0o640);
    expect(await p.undo()).toMatchObject({ ok: true });
    expect(p.text()).toBe('one\n');
    expect(attributes(p.file)).toContain(TAGS);
    expect(readdirSync(p.dir)).toEqual(['a.md']);
  });

  it('stay on the file a link leads to', async () => {
    const p = project();
    execFileSync('xattr', ['-w', TAGS, 'Red', p.file]);
    symlinkSync(p.file, join(p.dir, 'link.md'));
    await p.run(editFileTool, { path: 'link.md', old_string: 'one', new_string: 'two' });
    expect(p.text()).toBe('two\n');
    expect(attributes(p.file)).toContain(TAGS);
  });
});

describe('a file with a second hard link (#376)', () => {
  it.each(CHANGES)(
    'is named in the result of %s, since the other name keeps the old content',
    async (_, tool, args) => {
      const p = project();
      linkSync(p.file, join(p.dir, 'b.md'));
      const r = await p.run(tool, args);
      expect(r.isError).toBeFalsy();
      expect(r.output).toContain(
        'a.md had 1 other name (a hard link), which still has the old content. Tell the user, in case that should change too.',
      );
      expect(p.text()).toContain('two');
      expect(readFileSync(join(p.dir, 'b.md'), 'utf8')).toBe('one\n');
    },
  );

  it('is not mentioned for an ordinary file', async () => {
    const p = project();
    expect((await p.run(editFileTool, { old_string: 'one', new_string: 'two' })).output).not.toContain('hard link');
  });
});
