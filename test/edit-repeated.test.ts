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

  const TWICE = ' If it should be there twice, put the text from that line in old_string.';

  it('says how to make it twice when old_string is still in the file, and that works', async () => {
    const p = project('<ul>\n</ul>\n');
    const add = change('</ul>', '  <li>row</li>\n</ul>');
    await p.edit(add);
    expect((await p.edit(add)).output).toBe(
      `This change is already in a.py (line 2). Don't send it again; continue with the next step.${TWICE}`,
    );
    await p.edit(change('  <li>row</li>', '  <li>row</li>\n  <li>row</li>'));
    expect(p.text()).toBe('<ul>\n  <li>row</li>\n  <li>row</li>\n</ul>\n');
  });

  it('says so for an old_string of several lines in a CRLF file, and not when old_string is gone', async () => {
    const p = project('a()\r\nb()\r\n');
    const add = change('a()\nb()', 'a()\nb()\nmore()');
    await p.edit(add);
    expect((await p.edit(add)).output).toContain(TWICE);
    const replaced = change('more()', 'other()');
    await p.edit(replaced);
    expect((await p.edit(replaced)).output).toMatch(/^This change is already in a\.py \(line 3\)\..*next step\.$/);
  });

  it('is not called made when what it wrote has been changed since, and not made either', async () => {
    const p = project('a = 0\nv = 1\n');
    const NEXT = 'To change it, copy old_string from there; otherwise continue with the next step.';
    await p.edit(change('v = 1', 'v = 10'));
    await p.edit(change('v = 10', 'v = 100'));
    const again = await p.edit(change('v = 1', 'v = 10'));
    expect(again.isError).toBeFalsy();
    expect(again.output).toBe(`Nothing changed: line 2 of a.py now reads "v = 100". ${NEXT}`);
    expect(p.text()).toBe('a = 0\nv = 100\n');

    // The line that was changed is the one shown, in an edit of several.
    const lines = project('a = 0\r\nv = 1\r\n');
    await lines.edit(change('a = 0\nv = 1', 'a = 0\nv = 12'));
    await lines.edit(change('v = 12', 'v = 123'));
    expect((await lines.edit(change('a = 0\nv = 1', 'a = 0\nv = 12'))).output).toBe(
      `Nothing changed: line 2 of a.py now reads "v = 123". ${NEXT}`,
    );
    expect(lines.text()).toBe('a = 0\r\nv = 123\r\n');
  });

  it('is not called made when the text is only the start of a longer word in the file', async () => {
    const p = project('mode = 1\n');
    await p.edit(change('mode = 1', 'mode = 2'));
    await p.edit(change('mode = 2', 'mode = 20'));
    const again = await p.edit(change('mode = 1', 'mode = 2'));
    expect(again.isError).toBe(true);
    expect(again.output).toMatch(/^old_string not found/);
    expect((await p.edit(change('mode = 2', 'mode = 2'))).output).toMatch(/^Nothing changed in a\.py/);
    expect(p.text()).toBe('mode = 20\n');
  });
});
