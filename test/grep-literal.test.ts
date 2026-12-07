import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { grepTool, literalPattern } from '../src/tools/fs';
import { realTempDir, toolCtx } from './helpers';

const NOTE = "Searched as plain text: the pattern isn't a valid regex.";

const grep = async (pattern: string, cwd: string, readBlocked?: (tool: string, abs: string) => boolean) => {
  const ctx = { ...toolCtx(cwd), readBlocked };
  return (await grepTool.run({ pattern } as never, ctx as never)) as { output: string; isError?: boolean };
};

describe('grep with a pattern that is not a valid regex', () => {
  it('searches for it as plain text and says so on the first line', async () => {
    const proj = realTempDir('grep-literal');
    writeFileSync(join(proj, 'a.js'), 'function foo(a) {}\n');
    const r = await grep('foo(', proj);
    expect(r.isError).toBeFalsy();
    expect(r.output.split('\n')[0]).toBe(NOTE);
    expect(r.output).toMatch(/a\.js:1:/);
  });

  it('does not add the note to a pattern that is a valid regex', async () => {
    const proj = realTempDir('grep-literal');
    writeFileSync(join(proj, 'a.js'), 'foo\n');
    const r = await grep('fo+', proj);
    expect(r.isError).toBeFalsy();
    expect(r.output).not.toContain('Searched as plain text');
    expect(r.output).toMatch(/a\.js:1:/);
  });

  it('searches for a dash pattern as text, never as an rg flag', async () => {
    const proj = realTempDir('grep-literal');
    writeFileSync(join(proj, 'flags.txt'), '--pre=x(\n');
    const r = await grep('--pre=x(', proj);
    expect(r.isError).toBeFalsy();
    expect(r.output.split('\n')[0]).toBe(NOTE);
    expect(r.output).toMatch(/flags\.txt:1:/);
  });

  it('keeps the deny rules on the plain-text retry', async () => {
    const proj = realTempDir('grep-literal');
    writeFileSync(join(proj, 'a.js'), 'function foo(a) {}\n');
    writeFileSync(join(proj, 'secret.js'), 'foo(secret)\n');
    const r = await grep('foo(', proj, (_tool, abs) => abs.endsWith('secret.js'));
    expect(r.output).toMatch(/a\.js/);
    expect(r.output).not.toMatch(/secret\.js/);
    expect(r.output).not.toContain('foo(secret)');
    expect(r.output).toContain('1 file left out');
  });
});

describe('literalPattern', () => {
  it('escapes a pattern that is not a valid regex', () => {
    const { re, literal } = literalPattern('foo(');
    expect(literal).toBe(true);
    expect(re.test('function foo(a)')).toBe(true);
    expect(re.test('foo')).toBe(false);
  });

  it('keeps a valid regex as a regex', () => {
    const { re, literal } = literalPattern('fo+');
    expect(literal).toBe(false);
    expect(re.test('foo')).toBe(true);
  });
});
