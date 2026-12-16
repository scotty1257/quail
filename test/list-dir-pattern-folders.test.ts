import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { listDirTool } from '../src/tools/fs';
import type { ToolResult } from '../src/tools/registry';
import { tempDir, toolCtx } from './helpers';

describe('list_dir with a pattern', () => {
  it('says the folder is missing rather than "No matches."', async () => {
    const proj = tempDir('proj');
    const r = (await listDirTool.run({ path: 'srcc', pattern: '**/*.ts' }, toolCtx(proj) as never)) as ToolResult;
    expect(r.isError).toBe(true);
    expect(r.output).toMatch(/not found/i);
  });

  it('says a pattern reaching a skipped folder was skipped', async () => {
    const proj = tempDir('proj');
    mkdirSync(join(proj, 'build'));
    writeFileSync(join(proj, 'build', 'release.sh'), 'x');
    const r = (await listDirTool.run({ pattern: 'build/*' }, toolCtx(proj) as never)) as ToolResult;
    expect(r.output).toMatch(/skips build/);
  });

  it('a real empty match still says "No matches."', async () => {
    const proj = tempDir('proj');
    const r = (await listDirTool.run({ pattern: '**/*.ts' }, toolCtx(proj) as never)) as ToolResult;
    expect(r.output).toBe('No matches.');
  });
});
