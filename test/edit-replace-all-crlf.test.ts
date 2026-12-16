import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { editFileTool } from '../src/tools/edit';
import type { ToolResult } from '../src/tools/registry';
import { tempDir, toolCtx } from './helpers';

const edit = (proj: string, args: Record<string, unknown>) =>
  editFileTool.run({ path: 'a.cs', ...args } as never, toolCtx(proj) as never);

describe('edit_file on a CRLF file with a multi-line old_string', () => {
  it('replace_all replaces every copy and keeps CRLF', async () => {
    const proj = tempDir('proj');
    writeFileSync(join(proj, 'a.cs'), 'a();\r\nb();\r\nx();\r\na();\r\nb();\r\n');
    await edit(proj, { old_string: 'a();\nb();', new_string: 'c();\nd();', replace_all: true });
    expect(readFileSync(join(proj, 'a.cs'), 'utf8')).toBe('c();\r\nd();\r\nx();\r\nc();\r\nd();\r\n');
  });

  it('without replace_all two copies are still refused', async () => {
    const proj = tempDir('proj');
    const text = 'a();\r\nb();\r\nx();\r\na();\r\nb();\r\n';
    writeFileSync(join(proj, 'a.cs'), text);
    const r = (await edit(proj, { old_string: 'a();\nb();', new_string: 'c();' })) as ToolResult;
    expect(r.output).toMatch(/2 times/);
    expect(readFileSync(join(proj, 'a.cs'), 'utf8')).toBe(text);
  });
});
