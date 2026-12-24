import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { editFileTool, undoLast } from '../src/tools/edit';
import type { ToolResult } from '../src/tools/registry';
import { tempDir, toolCtx } from './helpers';

/** A project holding a.py with `text`, and edits of it in a conversation of its own. */
function project(text: string) {
  const dir = tempDir('repeated');
  const file = join(dir, 'a.py');
  writeFileSync(file, text);
  const ctx = { ...toolCtx(dir), conversation: dir } as never;
  return {
    edit: async (args: Record<string, unknown>) =>
      (await editFileTool.run({ path: 'a.py', ...args } as never, ctx)) as ToolResult,
    preview: async (args: Record<string, unknown>) =>
      (await editFileTool.preview?.({ path: 'a.py', ...args } as never, ctx)) as string | undefined,
    dir,
    undo: () => undoLast(dir),
    text: () => readFileSync(file, 'utf8'),
  };
}

const change = (old_string: string, new_string: string) => ({ old_string, new_string });

describe('an edit that is sent again and still matches, in what it wrote itself (#445)', () => {
  it.each([
    ['one line made deeper', 'if x:\n  run_it()\n', change('  run_it()', '    run_it()')],
    ['one line made deeper from its first word', 'if x:\n  run_it()\n', change('run_it()', '  run_it()')],
    ['several lines made deeper', 'if x:\n  a()\n  b()\nc()\n', change('  a()\n  b()', '    a()\n    b()')],
    ['lines put in a block', 'if x:\n    a()\n    b()\n', change('a()\nb()', 'if y:\n    a()\n    b()')],
    ['lines with other line ends', 'if x:\r\n  a()\r\n  b()\r\n', change('  a()\n  b()', '    a()\n    b()')],
    ['a line added below', 'import a\n\nx = 1\n', change('import a', 'import a\nimport b')],
    ['every copy', 'a()\nb()\na()\n', { ...change('a()', 'wait(a())'), replace_all: true }],
  ])('is not made twice: %s', async (_, text, args) => {
    const p = project(text);
    expect((await p.edit(args)).output).toMatch(/^Edited a\.py/);
    const done = p.text();
    expect(await p.preview(args)).toBeUndefined();
    const again = await p.edit(args);
    expect(again.isError).toBeFalsy();
    expect(again.output).toMatch(/^This change is already in a\.py \(line \d\)\. Don't send it again/);
    expect(p.text()).toBe(done);
  });

  it('is made where the text is in the file outside what it wrote', async () => {
    const p = project('  run_it()\n');
    const deeper = change('  run_it()', '    run_it()');
    await p.edit(deeper);
    await p.undo();
    expect((await p.edit(deeper)).output).toMatch(/^Edited a\.py/);
    writeFileSync(join(p.dir, 'a.py'), '    run_it()\nif x:\n  run_it()\n');
    expect((await p.edit(deeper)).output).toMatch(/^old_string appears 2 times/);
  });

  it('is told apart from a new edit that goes one level deeper', async () => {
    const p = project('run_it()\n');
    await p.edit(change('run_it()', '  run_it()'));
    expect((await p.edit(change('  run_it()', '    run_it()'))).output).toMatch(/^Edited a\.py/);
    expect(p.text()).toBe('    run_it()\n');
    expect((await p.edit(change('run_it()', '  run_it()'))).output).toMatch(/^This change is already in/);
  });

  it('is skipped in a list of edits, whose other edits are made', async () => {
    const p = project('  a()\nb()\n');
    const deeper = change('  a()', '    a()');
    await p.edit({ edits: [deeper, change('b()', 'c()')] });
    expect(p.text()).toBe('    a()\nc()\n');
    expect((await p.edit({ edits: [deeper, change('c()', 'd()')] })).output).toMatch(/^Edited a\.py/);
    expect(p.text()).toBe('    a()\nd()\n');
    expect((await p.edit({ edits: [deeper] })).output).toMatch(/^This change is already in a\.py/);
  });
});
