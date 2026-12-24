import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { grepTool } from '../src/tools/fs';
import { realTempDir, toolCtx } from './helpers';

const CASE_NOTE = 'No matches with that exact case. Matches ignoring case:';

const grep = async (pattern: string, cwd: string, readBlocked?: (tool: string, abs: string) => boolean) => {
  const ctx = { ...toolCtx(cwd), readBlocked };
  return (await grepTool.run({ pattern } as never, ctx as never)) as { output: string; isError?: boolean };
};

describe('grep that finds nothing with the exact case', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('tries again ignoring case and says so on the first line', async () => {
    const proj = realTempDir('grep-ignore-case');
    writeFileSync(join(proj, 'a.ts'), 'const userId = 1;\n');
    const r = await grep('userid', proj);
    expect(r.isError).toBeFalsy();
    expect(r.output.split('\n')[0]).toBe(CASE_NOTE);
    expect(r.output).toMatch(/a\.ts:1:/);
  });

  it('does not add the case note when the exact case matches', async () => {
    const proj = realTempDir('grep-ignore-case');
    writeFileSync(join(proj, 'a.ts'), 'const userId = 1;\n');
    const r = await grep('userId', proj);
    expect(r.output).not.toContain(CASE_NOTE);
    expect(r.output).toMatch(/a\.ts:1:/);
  });

  it('still says no matches when ignoring case finds nothing either', async () => {
    const proj = realTempDir('grep-ignore-case');
    writeFileSync(join(proj, 'a.ts'), 'const userId = 1;\n');
    const r = await grep('nothinghere', proj);
    expect(r.output.startsWith('No matches.')).toBe(true);
    expect(r.output).not.toContain(CASE_NOTE);
  });

  it('keeps the deny rules on the case-insensitive retry', async () => {
    const proj = realTempDir('grep-ignore-case');
    writeFileSync(join(proj, 'a.ts'), 'const userId = 1;\n');
    writeFileSync(join(proj, 'secret.ts'), 'USERID=1\n');
    const r = await grep('userid', proj, (_tool, abs) => abs.endsWith('secret.ts'));
    expect(r.output).toMatch(/a\.ts/);
    expect(r.output).not.toContain('USERID=1');
    expect(r.output).toContain('1 file left out');
  });

  it('puts the plain-text note before the case note when both apply', async () => {
    const proj = realTempDir('grep-ignore-case');
    writeFileSync(join(proj, 'a.ts'), 'userid(x)\n');
    const r = await grep('USERID(', proj);
    const lines = r.output.split('\n');
    expect(lines[0]).toBe("Searched as plain text: the pattern isn't a valid regex.");
    expect(lines[1]).toBe(CASE_NOTE);
    expect(r.output).toMatch(/a\.ts:1:userid\(x\)/);
  });

  it('retries ignoring case when rg is not installed too', async () => {
    const proj = realTempDir('grep-ignore-case');
    writeFileSync(join(proj, 'a.ts'), 'const userId = 1;\n');
    vi.stubEnv('PATH', '/nonexistent');
    const r = await grep('userid', proj);
    expect(r.output.split('\n')[0]).toBe(CASE_NOTE);
    expect(r.output).toMatch(/a\.ts:1:/);
  });

  it('sums up an empty search in the same words when rg is not installed', async () => {
    const proj = realTempDir('grep-ignore-case');
    writeFileSync(join(proj, 'a.ts'), 'const userId = 1;\n');
    vi.stubEnv('PATH', '/nonexistent');
    const r = (await grepTool.run({ pattern: 'nothinghere' } as never, toolCtx(proj) as never)) as { summary?: string };
    expect(r.summary).toBe('no matches');
  });
});
