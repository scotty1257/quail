import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { projectFiles } from '../src/repo/project';
import { tempDir } from './helpers';

describe('project files in a big repository', () => {
  it('still leaves ignored files out when the listing passes 1 MB', () => {
    const proj = tempDir('proj');
    execFileSync('git', ['init', '-q'], { cwd: proj });
    writeFileSync(join(proj, '.gitignore'), 'generated/\n');
    mkdirSync(join(proj, 'generated'));
    writeFileSync(join(proj, 'generated', 'secretdump.txt'), 'x');
    const dir = join(proj, `src-${'d'.repeat(150)}`);
    mkdirSync(dir);
    for (let i = 0; i < 6000; i++) writeFileSync(join(dir, `module-${'n'.repeat(30)}-${i}.ts`), '');
    const files = projectFiles(proj);
    expect(files.filter((f) => f.startsWith('generated'))).toEqual([]);
    expect(files.length).toBeGreaterThanOrEqual(6000);
  }, 60000);

  it('walks a folder that is not a repository', () => {
    const proj = tempDir('plain');
    writeFileSync(join(proj, 'a.txt'), 'x');
    expect(projectFiles(proj)).toEqual(['a.txt']);
  });
});
