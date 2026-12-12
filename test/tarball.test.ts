import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/** What `npm pack` would put in the tarball for this package.json, given a dist folder as full as a Mac build
 * leaves it: the Mac app, its helper.json (absolute /Users and Homebrew paths), the desktop helper and source maps. */
function packedFiles(): string[] {
  const dir = mkdtempSync(join(tmpdir(), 'quail-pack-'));
  for (const f of ['package.json', 'README.md', 'LICENSE']) copyFileSync(f, join(dir, f));
  const files: Record<string, string> = {
    'dist/quail.js': '#!/usr/bin/env node\n',
    'dist/app.js': '',
    'dist/app.js.map': '{}',
    'dist/desktop-helper.js': '',
    'dist/desktop-helper.js.map': '{}',
    'dist/Quail.app/Contents/MacOS/Quail': '',
    'dist/Quail.app/Contents/Resources/helper.json': '{"node":"/opt/homebrew/bin/node","helper":"/Users/me/x.js"}',
  };
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(join(dir, path, '..'), { recursive: true });
    writeFileSync(join(dir, path), body);
  }
  const out = execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: dir, encoding: 'utf8' });
  return (JSON.parse(out) as { files: { path: string }[] }[])[0].files.map((f) => f.path).sort();
}

describe('npm tarball', () => {
  it('ships only the CLI: no Mac app, helper, source maps or developer-machine paths', () => {
    expect(packedFiles()).toEqual(['LICENSE', 'README.md', 'dist/app.js', 'dist/quail.js', 'package.json']);
  });

  it('rebuilds the CLI before packing, so the tarball is never a stale dist', () => {
    const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
    expect(pkg.scripts.prepack).toBe('npm run build');
  });
});
