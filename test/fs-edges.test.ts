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
