import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { grepTool } from '../src/tools/fs';
import { matchesGlobs, patternMeant } from '../src/tools/globs';
import type { ToolResult } from '../src/tools/registry';
import { realTempDir, toolCtx } from './helpers';

const hasRg = spawnSync('rg', ['--version']).status === 0;

/** A git project with these files. */
function project(files: Record<string, string>) {
  const dir = realTempDir('forms');
  mkdirSync(join(dir, '.git'));
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  return dir;
}

const grep = async (dir: string, args: Record<string, unknown>) =>
  (await grepTool.run(args as never, toolCtx(dir) as never)) as ToolResult;

describe('patternMeant', () => {
  it.each([
    ['/needle/', 'needle'],
    ['/needle/i', '(?i)needle'],
    ['/a\\/b/g', 'a/b'],
    ['"needle"', 'needle'],
    ["'two words'", 'two words'],
    ['`needle`', 'needle'],
    ['a\\|b', 'a|b'],
    ['"/a\\|b/i"', '(?i)a|b'],
  ])('reads %s as the pattern another tool would', (pattern, meant) => {
    expect(patternMeant(pattern)).toEqual(meant);
  });

  it.each(['needle', 'a|b', '/usr/local/bin', '/usr/lib/', '/', '""', '"a" + "b"', 'a \\|\\| b', '\\|', 'a\\\\|b'])(
    'leaves %s alone',
    (pattern) => {
      expect(patternMeant(pattern)).toBeUndefined();
    },
  );
});

describe('matchesGlobs', () => {
  it.each([
    [[], 'src/a.ts', true],
    [['*.ts'], 'src/a.ts', true],
    [['*.ts'], 'src/a.js', false],
    [['src/*.ts'], 'src/a.ts', true],
    [['src/*.ts'], 'lib/src/a.ts', false],
    [['/src/**/*.ts'], 'src/x/y/a.ts', true],
    [['*.ts', '!*.test.ts'], 'a.test.ts', false],
    [['!*.test.ts'], 'a.ts', true],
    [['!gen'], 'src/gen/a.ts', false],
    [['!gen/'], 'src/gen/a.ts', false],
    [['!src/gen/**'], 'src/gen/a.ts', false],
    [['*.{ts,tsx}'], 'a.tsx', true],
    [['**'], '.env', true],
    [['*'], 'src/.env', true],
    [['src/**'], 'src/.cache/a.ts', true],
    [['?env'], '.env', true],
    [['[.]env', '.e*'], '.env', true],
    [['*.ts'], '.env', false],
    [['**', '!*.env'], '.env', false],
  ])('%j and %s: %s', (globs, path, expected) => {
    expect(matchesGlobs(globs, path)).toBe(expected);
  });
});

// The same with ripgrep and with quail's own walk, which runs where ripgrep isn't installed.
describe.each([
  ['with ripgrep', hasRg],
  ['without ripgrep', false],
])('grep %s', (name, withRg) => {
  const skip = name === 'with ripgrep' && !hasRg;
  const run = (dir: string, args: Record<string, unknown>) => {
    if (!withRg) vi.stubEnv('PATH', '/nonexistent');
    return grep(dir, args);
  };
  afterEach(() => vi.unstubAllEnvs());

  it.skipIf(skip).each([
    ['/needle/i', '(?i)needle', 'a.ts:1:const NEEDLE = 1;'],
    ['"NEEDLE"', 'NEEDLE', 'a.ts:1:const NEEDLE = 1;'],
    ['absent\\|NEEDLE', 'absent|NEEDLE', 'a.ts:1:const NEEDLE = 1;'],
  ])('finds what %s means elsewhere, and says what to write (#445)', async (pattern, meant, line) => {
    const r = await run(project({ 'a.ts': 'const NEEDLE = 1;\n' }), { pattern });
    expect(r.output).toBe(`Nothing matches ${pattern} as it is written. Write ${meant} instead. Its matches:\n${line}`);
  });

  it.skipIf(skip).each([
    ['/api/i', "get('/api/items')"],
    ['"needle"', 'say("needle")'],
    ['a\\|b', 'grep "a|b"'],
  ])('still finds the text %s where it is there with its marks', async (pattern, text) => {
    const r = await run(project({ 'a.ts': `${text}\nneedle a b api\n` }), { pattern });
    expect(r.output).toBe(`a.ts:1:${text}`);
  });

  it.skipIf(skip)('says "No matches" once when neither is there', async () => {
    const r = await run(project({ 'a.ts': 'x\n' }), { pattern: '/needle/i' });
    expect(r.output).toMatch(/^No matches\./);
    expect(r.output).not.toContain('as it is written');
  });

  it.skipIf(skip).each(['{*.ts', '*.{ts,tsx', '*.ts,{*.py', 'src/[ab.ts', '*.ts}'])(
    'says what to write for the glob %s, which is not a whole one (#366)',
    async (glob) => {
      const r = await run(project({ 'a.ts': 'needle\n' }), { pattern: 'needle', glob });
      expect(r).toEqual({
        output: `The glob "${glob}" isn't valid, so nothing was searched. Close every { and [ in it, as in "*.{ts,tsx}", or give a simple one like "*.ts".`,
        isError: true,
        summary: 'invalid glob',
      });
    },
  );

  it.skipIf(skip).each([
    ['[z-a]*.ts', 'Write a range from low to high, as in "[a-z]"'],
    ['src/[a-c9-0]/*.ts', 'Write a range from low to high, as in "[a-z]"'],
    ['*.ts\\', 'Leave out the \\ at the end'],
  ])('says what is wrong with the glob %s', async (glob, advice) => {
    const r = await run(project({ 'a.ts': 'needle\n' }), { pattern: 'needle', glob });
    expect(r).toEqual({
      output: `The glob "${glob}" isn't valid, so nothing was searched. ${advice}, or give a simple one like "*.ts".`,
      isError: true,
      summary: 'invalid glob',
    });
  });

  it.skipIf(skip)('takes a glob whose brackets are closed or escaped', async () => {
    const dir = project({ 'app/[id]/a.ts': 'needle\n', 'b{.ts': 'needle\n' });
    for (const [glob, name] of [
      ['app/\\[id\\]/*.{ts,tsx}', 'app/[id]/a.ts'],
      ['[a-c][{].ts', 'b{.ts'],
      ['b\\{.ts', 'b{.ts'],
      ['*[]{].ts', 'b{.ts'],
    ])
      expect((await run(dir, { pattern: 'needle', glob })).output, glob).toBe(`${name}:1:needle`);
  });

  it.skipIf(skip)('searches only the files the glob matches', async () => {
    const files = { 'src/utils/a.ts': 'needle\n', 'src/a.test.ts': 'needle\n', 'c.py': 'needle\n' };
    const dir = project(files);
    const found = async (args: Record<string, unknown>) => {
      const lines = (await run(dir, { pattern: 'needle', ...args })).output.split('\n');
      return lines.map((l) => l.replace(/:1:needle$/, '')).sort();
    };
    expect(await found({ glob: '*.ts' })).toEqual(['src/a.test.ts', 'src/utils/a.ts']);
    expect(await found({ glob: '!*.test.ts,*.ts' })).toEqual(['src/utils/a.ts']);
    expect(await found({ glob: 'utils/*.ts', path: 'src' })).toEqual(['src/utils/a.ts']);
    const none = await run(dir, { pattern: 'needle', glob: '*.rs' });
    expect(none.output).toMatch(/^No file matches the glob "\*\.rs", so nothing was searched\./);
  });
});
