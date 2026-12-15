import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { listMentionPaths } from '../src/interaction/mentionpaths';
import { tempDir } from './helpers';

const sorted = (paths: string[]) => paths.map((p) => p.normalize('NFC')).sort();

describe('the @ completion file list', () => {
  it('holds non-ASCII names as they are on disk, in a git repository', () => {
    const cwd = tempDir('mention-paths');
    execFileSync('git', ['init', '-q'], { cwd });
    writeFileSync(join(cwd, 'café-notes.md'), 'x');
    writeFileSync(join(cwd, '日本.txt'), 'x');
    expect(sorted(listMentionPaths(cwd))).toEqual(['café-notes.md', '日本.txt'].sort());
  });

  it('derives folders from non-ASCII names, and keeps names with spaces', () => {
    const cwd = tempDir('mention-paths');
    execFileSync('git', ['init', '-q'], { cwd });
    mkdirSync(join(cwd, 'dossiê'));
    writeFileSync(join(cwd, 'dossiê', 'my notes.md'), 'x');
    expect(sorted(listMentionPaths(cwd))).toEqual(['dossiê/', 'dossiê/my notes.md']);
  });

  it('lists non-ASCII names outside a repository too', () => {
    const cwd = tempDir('mention-paths');
    writeFileSync(join(cwd, 'café.md'), 'x');
    expect(sorted(listMentionPaths(cwd))).toEqual(['café.md']);
  });
});
