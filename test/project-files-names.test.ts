import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { listMentionPaths } from '../src/interaction/mentionpaths';
import { projectFiles } from '../src/repo/project';
import { readFileTool } from '../src/tools/fs';
import { tempDir, toolCtx } from './helpers';

const NAMES = ['lib/café.ts', 'lib/日本語.ts', 'lib/emoji-🦆.ts', 'lib/q"uote.ts', 'lib/tab\tname.ts', 'lib/plain.ts'];

function repo() {
  const proj = tempDir('names');
  execFileSync('git', ['init', '-q'], { cwd: proj });
  mkdirSync(join(proj, 'lib'));
  for (const n of NAMES) writeFileSync(join(proj, n), 'export {};\n');
  return proj;
}

describe('files with unusual names (#252)', () => {
  it('projectFiles returns names exactly as on disk', () => {
    expect(projectFiles(repo()).sort()).toEqual([...NAMES].sort());
  });

  it('the @ list offers them as they are', () => {
    const paths = listMentionPaths(repo());
    for (const n of NAMES) expect(paths).toContain(n);
  });

  it('read_file suggests a non-ASCII name in "Did you mean"', async () => {
    const proj = repo();
    const r = await readFileTool.run({ path: 'café.ts' } as never, toolCtx(proj) as never);
    expect(typeof r === 'string' ? r : r.output).toContain('Did you mean: lib/café.ts');
  });
});
