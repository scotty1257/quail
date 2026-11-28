import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readFileTool } from '../src/tools/fs';
import type { ToolResult } from '../src/tools/registry';
import { tempDir, toolCtx } from './helpers';

describe('read_file re-reads', () => {
  const ctx = (cwd: string) => ({ ...toolCtx(cwd), inContext: () => true });
  const read = async (cwd: string, path: string) =>
    (await readFileTool.run({ path } as never, ctx(cwd) as never)) as ToolResult;

  // nemotron and LFM stalled on refused re-reads of 6–8 line files in the live bench.
  it('returns a small unchanged file again, marked as unchanged', async () => {
    const d = tempDir('reread-small');
    writeFileSync(join(d, 'a.js'), 'function sum(xs) {\n  return 0;\n}\n');
    const r = await read(d, 'a.js');
    expect(r.isError).toBeFalsy();
    expect(r.output.startsWith('(unchanged since you last read it)\n')).toBe(true);
    expect(r.output).toContain('2│  return 0;');
  });

  it('still refuses to resend a large unchanged range', async () => {
    const d = tempDir('reread-large');
    writeFileSync(join(d, 'big.js'), Array.from({ length: 300 }, (_, i) => `const v${i} = ${i};`).join('\n'));
    const r = await read(d, 'big.js');
    expect(r.output).toMatch(/is unchanged since you last read it/);
    expect(r.output).not.toContain('const v5 = 5;');
  });
});
