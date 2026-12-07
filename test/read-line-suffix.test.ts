import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEFAULTS } from '../src/config';
import { readFileTool, splitLineSuffix } from '../src/tools/fs';
import type { ToolResult } from '../src/tools/registry';
import { tempDir } from './helpers';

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
});
