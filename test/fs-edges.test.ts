import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { grepTool, listDirTool, readFileTool } from '../src/tools/fs';
import { realTempDir, toolCtx } from './helpers';

/** These cases are about ripgrep's behaviour; without rg, grep uses its own walk (CI's ubuntu image has no rg). */
const hasRg = spawnSync('rg', ['--version']).status === 0;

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

describe('read_file when the range holds no lines (#187)', () => {
  it('says how long the file is when the offset is past its end, instead of answering with nothing', async () => {
    const d = realTempDir('fs-edges');
    writeFileSync(join(d, 'f.txt'), 'a\nb\nc\n');
    const r = await read(d, { path: 'f.txt', offset: 50 });
    expect(r.output).toBe('f.txt has 3 lines, so there is nothing at line 50. Read it from an earlier offset.');
    expect(r.isError).toBeFalsy();
    expect((await read(d, { path: 'f.txt', offset: 4 })).output).toMatch(/has 3 lines.*nothing at line 4/);
    // The last line itself is still a normal read.
    expect((await read(d, { path: 'f.txt', offset: 3 })).output).toBe('3│c');
  });

  it('says "1 line" for a one-line file', async () => {
    const d = realTempDir('fs-edges');
    writeFileSync(join(d, 'one.txt'), 'only\n');
    expect((await read(d, { path: 'one.txt', offset: 9 })).output).toMatch(/^one\.txt has 1 line, so/);
  });

  it.each([0, -1, -400])('reads the default range when limit is %d', async (limit) => {
    const d = realTempDir('fs-edges');
    writeFileSync(join(d, 'f.txt'), 'a\nb\nc\n');
    expect((await read(d, { path: 'f.txt', limit })).output).toBe('1│a\n2│b\n3│c');
  });

  it('says an empty file is empty', async () => {
    const d = realTempDir('fs-edges');
    writeFileSync(join(d, 'empty.txt'), '');
    const r = await read(d, { path: 'empty.txt' });
    expect(r.output).toBe('empty.txt is empty.');
    expect(r.isError).toBeFalsy();
    expect((await read(d, { path: 'empty.txt', offset: 20 })).output).toBe('empty.txt is empty.');
  });

  it('still shows a file that is one blank line', async () => {
    const d = realTempDir('fs-edges');
    writeFileSync(join(d, 'nl.txt'), '\n');
    expect((await read(d, { path: 'nl.txt' })).output).toBe('1│');
  });
});

const grep = async (cwd: string, pattern: string, path?: string) =>
  (await grepTool.run({ pattern, path } as never, toolCtx(cwd) as never)) as { output: string; isError?: boolean };

describe.skipIf(!hasRg || process.getuid?.() === 0)('grep when one file cannot be read', () => {
  it('returns the matches it can read and names the file it could not', async () => {
    const d = realTempDir('fs-edges');
    writeFileSync(join(d, 'ok.txt'), 'needle here\n');
    writeFileSync(join(d, 'locked.txt'), 'needle\n');
    chmodSync(join(d, 'locked.txt'), 0o000);
    try {
      const r = await grep(d, 'needle', '.');
      expect(r.isError).toBeFalsy();
      expect(r.output).toContain('ok.txt');
      expect(r.output).toContain('needle here');
      expect(r.output).toContain("couldn't read: locked.txt");
    } finally {
      chmodSync(join(d, 'locked.txt'), 0o644);
    }
  });

  it('does not name an unreadable file a deny rule covers', async () => {
    const d = realTempDir('fs-edges');
    writeFileSync(join(d, 'ok.txt'), 'needle here\n');
    writeFileSync(join(d, 'secret.txt'), 'needle\n');
    chmodSync(join(d, 'secret.txt'), 0o000);
    try {
      const ctx = { ...toolCtx(d), readBlocked: (_tool: string, abs: string) => abs === join(d, 'secret.txt') };
      const r = (await grepTool.run({ pattern: 'needle', path: '.' } as never, ctx as never)) as { output: string };
      expect(r.output).toContain('needle here');
      expect(r.output).not.toContain('secret.txt');
    } finally {
      chmodSync(join(d, 'secret.txt'), 0o644);
    }
  });

  it('says No matches, not an error, when the only unreadable file is the one that matches', async () => {
    const d = realTempDir('fs-edges');
    writeFileSync(join(d, 'ok.txt'), 'nothing\n');
    writeFileSync(join(d, 'locked.txt'), 'needle\n');
    chmodSync(join(d, 'locked.txt'), 0o000);
    try {
      const r = await grep(d, 'needle', '.');
      expect(r.isError).toBeFalsy();
      expect(r.output.startsWith('No matches.')).toBe(true);
      expect(r.output).toContain("couldn't read: locked.txt");
    } finally {
      chmodSync(join(d, 'locked.txt'), 0o644);
    }
  });

  it('still reports a missing path as an error', async () => {
    const d = realTempDir('fs-edges');
    const r = await grep(d, 'needle', 'no-such-folder');
    expect(r.isError).toBe(true);
  });
});

const list = async (cwd: string, args: Record<string, unknown>) =>
  (await listDirTool.run(args as never, toolCtx(cwd) as never)) as { output: string };

describe.skipIf(!hasRg)('grep no-match reply and hidden folders', () => {
  it('says hidden and .gitignore-d files were skipped when the only match is in a hidden folder', async () => {
    const d = realTempDir('fs-edges');
    mkdirSync(join(d, '.github'));
    writeFileSync(join(d, '.github', 'ci.yml'), 'needle\n');
    writeFileSync(join(d, 'src.txt'), 'nothing\n');
    const r = await grep(d, 'needle', '.');
    expect(r.output.startsWith('No matches.')).toBe(true);
    expect(r.output.split('\n').some((l) => /hidden/i.test(l) && /\.gitignore/.test(l))).toBe(true);
  });

  it('finds the match when the hidden folder is the path given', async () => {
    const d = realTempDir('fs-edges');
    mkdirSync(join(d, '.github'));
    writeFileSync(join(d, '.github', 'ci.yml'), 'needle\n');
    const r = await grep(d, 'needle', '.github');
    expect(r.output).toContain('ci.yml:1:needle');
    expect(r.output).not.toContain('No matches.');
  });

  it('leaves the hint off a reply that found matches', async () => {
    const d = realTempDir('fs-edges');
    writeFileSync(join(d, 'a.txt'), 'needle\n');
    const r = await grep(d, 'needle', '.');
    expect(r.output).not.toMatch(/hidden/);
  });
});

describe('list_dir with a pattern and the 300-match cap', () => {
  const makeFiles = (d: string, n: number) => {
    for (let i = 1; i <= n; i++) writeFileSync(join(d, `f${String(i).padStart(3, '0')}.txt`), '');
  };

  it('says it stopped at 300 when there are more matches', async () => {
    const d = realTempDir('fs-edges');
    makeFiles(d, 350);
    const r = await list(d, { pattern: '*.txt' });
    expect(r.output).toContain('(stopped at 300; narrow the pattern)');
  });

  it('adds no such note at exactly 300 matches', async () => {
    const d = realTempDir('fs-edges');
    makeFiles(d, 300);
    const r = await list(d, { pattern: '*.txt' });
    expect(r.output).not.toContain('stopped at 300');
  });
});
