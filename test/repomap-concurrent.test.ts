import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildRepoIndex } from '../src/repo/repomap';
import { tempDir } from './helpers';

/** A temp project holding `files`. */
function project(files: Record<string, string>): string {
  const cwd = realpathSync(tempDir('map-concurrent'));
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(cwd, name, '..'), { recursive: true });
    writeFileSync(join(cwd, name), text);
  }
  return cwd;
}

// Two sessions in different folders (two code sessions in one test file, or two on the web hub) start their maps at
// once, before tree-sitter has loaded. Starting it twice left JavaScript parsing nothing for the rest of the process.
// This file runs first thing in a fresh module, so tree-sitter has not loaded yet.
describe('the tree-sitter repo map, built for two folders at once', () => {
  it('still parses every language afterwards', async () => {
    const js = project({ 'a.js': 'export function first() {}\n' });
    const py = project({ 'main.py': 'def main():\n    pass\n' });
    const [a, b] = await Promise.all([buildRepoIndex(js, ['a.js']), buildRepoIndex(py, ['main.py'])]);
    expect(a?.map).toContain('function first()');
    expect(b?.map).toContain('def main()');
    const later = await buildRepoIndex(project({ 'src/app.js': 'export function startApp() {}\n' }), ['src/app.js']);
    expect(later?.map).toContain('function startApp()');
  });
});
