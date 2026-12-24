import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { expandMentions } from '../src/attachments';
import { completePaths, listMentionPaths } from '../src/interaction/mentionpaths';
import { createCompleter } from '../src/ui/complete';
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

describe('a file whose accents are stored as marks after their letters, as macOS writes them', () => {
  const [composed, marked] = ['NFC', 'NFD'].map((form) => 'café 서울.md'.normalize(form));

  it.each([
    ['one character', 'CAFÉ'.normalize('NFC')],
    ['a letter and its mark', 'CAFÉ'.normalize('NFD')],
    ['a Korean syllable', '서'.normalize('NFC')],
  ])('is offered by its own name for an accent typed as %s', (_how, typed) => {
    const paths = ['notes.md', `drafts/${marked}`, composed];
    expect(completePaths(paths, typed)).toEqual([composed, `drafts/${marked}`]);
    const items = createCompleter()(`@${typed}`, typed.length + 1, [], paths)?.items;
    expect(items?.map((i) => i.label)).toEqual([`@${composed}`, `@drafts/${marked}`]);
  });

  it('is still offered when its mark is typed after the letter was looked up', () => {
    const complete = createCompleter();
    const labels = (typed: string) => complete(`@${typed}`, typed.length + 1, [], [marked])?.items.map((i) => i.label);
    for (const typed of ['c', 'ca', 'caf', 'cafe']) labels(typed);
    expect(labels('cafe\u0301')).toEqual([`@${marked}`]);
  });

  it('is attached from what the completion put in the message', () => {
    const cwd = tempDir('mention-paths');
    writeFileSync(join(cwd, marked), 'two tables by the window');
    const paths = listMentionPaths(cwd);
    expect(paths).toEqual(readdirSync(cwd));
    const picked = createCompleter()('@café', 5, [], paths)?.items[0].value ?? '';
    expect(picked).toBe(`@${readdirSync(cwd)[0].replace(' ', '\\ ')} `);
    const sent = expandMentions(`read ${picked}please`, cwd, { allow: [], ask: [], deny: [] } as never);
    expect(sent.text).toContain('two tables by the window');
    expect(sent.files).toEqual(readdirSync(cwd));
  });
});
