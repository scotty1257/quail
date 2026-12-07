import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readFileTool } from '../src/tools/fs';
import { realTempDir, toolCtx } from './helpers';

const read = async (cwd: string, args: Record<string, unknown>) =>
  (await readFileTool.run(args as never, toolCtx(cwd) as never)) as { output: string; isError?: boolean };

const numbered = (n: number) => Array.from({ length: n }, (_, i) => `l${i + 1}`);

describe('read_file and the final newline', () => {
  it('reports a 400-line file that ends in a newline as 400 lines, with no "more lines" note', async () => {
    const d = realTempDir('fs-edges');
    writeFileSync(
      join(d, 'f.txt'),
      numbered(400)
        .map((l) => `${l}\n`)
        .join(''),
    );
    const r = await read(d, { path: 'f.txt' });
    expect(r.output).toContain('400│l400');
    expect(r.output).not.toContain('more lines');
    expect(r.output).not.toMatch(/401│/);
  });

  it('treats the same 400 lines without a final newline the same way', async () => {
    const d = realTempDir('fs-edges');
    writeFileSync(join(d, 'f.txt'), numbered(400).join('\n'));
    const r = await read(d, { path: 'f.txt' });
    expect(r.output).toContain('400│l400');
    expect(r.output).not.toContain('more lines');
    expect(r.output).not.toMatch(/401│/);
  });

  it('counts the lines left after the default 400-line limit exactly', async () => {
    const d = realTempDir('fs-edges');
    writeFileSync(
      join(d, 'f.txt'),
      numbered(600)
        .map((l) => `${l}\n`)
        .join(''),
    );
    const r = await read(d, { path: 'f.txt' });
    expect(r.output).toContain('400│l400');
    expect(r.output).toContain('… 200 more lines (use offset)');
  });
});
