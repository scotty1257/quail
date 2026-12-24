import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { grepTool } from '../src/tools/fs';
import type { ToolResult } from '../src/tools/registry';
import { realTempDir, toolCtx } from './helpers';

/** These cases are about ripgrep's behaviour; without rg, grep uses its own walk (CI's ubuntu image has no rg). */
const hasRg = spawnSync('rg', ['--version']).status === 0;

/** A folder with "needle" in each of `files`. */
function folder(files: string[], gitignore?: string) {
  const dir = realTempDir('grep-nogit');
  for (const f of files) {
    mkdirSync(dirname(join(dir, f)), { recursive: true });
    writeFileSync(join(dir, f), 'needle\n');
  }
  if (gitignore) writeFileSync(join(dir, '.gitignore'), gitignore);
  return dir;
}

const grep = async (dir: string, args: Record<string, unknown> = {}) =>
  (await grepTool.run({ pattern: 'needle', ...args } as never, toolCtx(dir) as never)) as ToolResult;

/** The files with a match, sorted. */
const found = async (dir: string, args?: Record<string, unknown>) =>
  (await grep(dir, args)).output
    .split('\n')
    .map((l) => l.replace(/:\d+:needle$/, ''))
    .sort();

const DEPENDENCY = 'node_modules/pkg/index.js';

describe.skipIf(!hasRg)('grep in a folder that is not a git repository (#322)', () => {
  it('follows .gitignore', async () => {
    const dir = folder(['src/a.js', DEPENDENCY, 'debug.log'], 'node_modules\n*.log\n');
    expect(await found(dir)).toEqual(['src/a.js']);
  });

  it('skips dependency and build folders with no .gitignore, as list_dir does, at any depth', async () => {
    const dir = folder(['src/a.js', DEPENDENCY, 'app/dist/a.js', 'build/a.js', 'target/a.js', 'venv/a.py']);
    expect(await found(dir)).toEqual(['src/a.js']);
    expect(await found(dir, { glob: '*.js' })).toEqual(['src/a.js']);
    expect(await found(dir, { glob: '**' })).toEqual(['src/a.js']);
    expect(await found(join(dir, 'src'), { path: dir })).toEqual(['a.js']);
  });

  it('finds the same files as the search without ripgrep', async () => {
    const dir = folder(['src/a.js', DEPENDENCY, 'build/a.js']);
    const withRg = await found(dir);
    vi.stubEnv('PATH', '/nonexistent');
    try {
      expect(await found(dir)).toEqual(withRg);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('still searches such a folder when path names it or a folder in it', async () => {
    const dir = folder(['src/a.js', DEPENDENCY], 'node_modules\n');
    expect(await found(dir, { path: 'node_modules' })).toEqual([DEPENDENCY]);
    expect(await found(dir, { path: 'node_modules/pkg' })).toEqual([DEPENDENCY]);
  });

  it('searches a folder that path names when .gitignore lists what is in it, still without node_modules', async () => {
    const dir = folder(['src/a.js', 'dist/a.js', 'dist/x/b.js', 'dist/node_modules/c.js'], 'dist/**\n');
    expect(await found(dir)).toEqual(['src/a.js']);
    expect(await found(dir, { path: 'dist' })).toEqual(['dist/a.js', 'dist/x/b.js']);
    expect(await found(dir, { path: 'dist/x' })).toEqual(['dist/x/b.js']);
    expect(await found(join(dir, 'dist'))).toEqual(['a.js', 'x/b.js']);
  });

  it('follows the .gitignore of a project that is itself in a folder named build', async () => {
    const dir = folder(['build/app/a.js', 'build/app/gen/big.js'], undefined);
    const app = join(dir, 'build/app');
    writeFileSync(join(app, '.gitignore'), 'gen/**\n');
    expect(await found(app)).toEqual(['a.js']);
    expect(await found(app, { path: 'gen' })).toEqual(['gen/big.js']);
  });

  it('says which folders it skipped when nothing matched', async () => {
    const r = await grep(folder(['build/a.js']));
    expect(r.summary).toBe('no matches');
    expect(r.output).toMatch(/node_modules, dist and build.*were skipped; give their path to search them/);
  });
});

describe.skipIf(!hasRg)('grep in a git repository', () => {
  it('searches an ignored folder that path names, without the dependencies in it (#445)', async () => {
    const files = ['src/a.js', 'dist/a.js', 'dist/x/b.js', 'dist/node_modules/c.js', 'out/a.log', 'out/b.log'];
    const dir = folder(files, 'dist/**\nout/*\n*.log\n');
    execFileSync('git', ['init', '-q', dir]);
    expect(await found(dir)).toEqual(['src/a.js']);
    expect(await found(dir, { path: 'dist' })).toEqual(['dist/a.js', 'dist/x/b.js']);
    expect(await found(dir, { path: 'dist/x' })).toEqual(['dist/x/b.js']);
    expect(await found(dir, { path: 'dist', glob: 'x/*.js' })).toEqual(['dist/x/b.js']);
    expect(await found(dir, { path: 'out' })).toEqual(['out/a.log', 'out/b.log']);
    expect(await found(join(dir, 'dist'))).toEqual(['a.js', 'x/b.js']);
    const none = await grep(dir, { path: 'dist', pattern: 'absent' });
    expect(none.output).toMatch(/^No matches\.\n.*node_modules, dist and build were skipped/);
    expect((await grep(dir, { path: 'dist', glob: '*.rs' })).output).toMatch(/^No file matches the glob/);
  });

  it('follows .gitignore only, so a tracked build folder is searched, from a folder below the root too', async () => {
    const dir = folder(['pkg/src/a.js', 'pkg/build/release.js', DEPENDENCY], 'node_modules\n');
    execFileSync('git', ['init', '-q', dir]);
    expect(await found(dir)).toEqual(['pkg/build/release.js', 'pkg/src/a.js']);
    expect(await found(join(dir, 'pkg'))).toEqual(['build/release.js', 'src/a.js']);
    expect((await grep(dir, { pattern: 'absent' })).output).toMatch(
      /Hidden folders and .gitignore'd files were skipped/,
    );
  });
});
