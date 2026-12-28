import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { expandMentions, namedPaths, readImageMentions } from '../src/attachments';
import { completePaths, listMentionPaths } from '../src/interaction/mentionpaths';
import { mentionText, writtenPath } from '../src/interaction/mentiontext';
import type { Rules } from '../src/settings';
import { createCompleter } from '../src/ui/complete';
import { completeMention, mentionAt } from '../web/src/composer';
import { tempDir } from './helpers';

/** A file picked from the @ menu is the file that is read, whatever is in its name. */

const NO_RULES: Rules = { allow: [], ask: [], deny: [] };
/** Names whose plain spelling the engine reads as another path. */
const ODD = ['what now?', 'back\\slash.txt', 'wow!', 'et al.', 'a) b)', 'ends\\', 'both\\?', 'x\ty.txt', 'why?!'];
const PLAIN = ['notes.md', 'my plan (v2).txt', 'Report (1)', 'a:2', '@home.txt', 'src/deep/er.ts'];

/** What the terminal's menu puts in the message for the one of `paths` that is `path`. */
const pickedInTerminal = (paths: string[], path: string, typed = '') =>
  createCompleter()(`@${typed}`, typed.length + 1, [], paths, paths.length)?.items.find((i) => i.label === `@${path}`)
    ?.value;

describe('a picked path', () => {
  it('is read as that very file, from the terminal and from the page', () => {
    const cwd = tempDir('mention-text');
    mkdirSync(join(cwd, 'src/deep'), { recursive: true });
    for (const name of [...ODD, ...PLAIN]) writeFileSync(join(cwd, name), `this is ${name}`);
    // What a careless mention of the odd ones names.
    for (const name of ['what now', 'backslash.txt', 'wow', 'et al', 'a) b', 'both', 'why'])
      writeFileSync(join(cwd, name), 'no');
    const paths = listMentionPaths(cwd);
    for (const path of [...ODD, ...PLAIN]) {
      if (!path.startsWith('src/')) expect(paths, path).toContain(path);
      const terminal = `read ${pickedInTerminal([...paths, 'src/deep/er.ts'], path)}please`;
      const page = `${completeMention('read @', { start: 5 }, 6, path).value}please`;
      expect(page, path).toBe(terminal);
      const sent = expandMentions(terminal, cwd, NO_RULES);
      expect(sent.files, terminal).toEqual([path]);
      expect(sent.blocks.join(), terminal).toContain(`this is ${path}`);
    }
  });

  it('attaches the very picture, and is known by its name when the message is edited', () => {
    const cwd = tempDir('mention-text');
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
      'base64',
    );
    writeFileSync(join(cwd, 'a\\b shot.png'), png);
    const text = mentionText('a\\b shot.png');
    expect(readImageMentions(text, cwd, NO_RULES)).toMatchObject({ names: ['a\\b shot.png'], skipped: [] });
    expect([...namedPaths(text)]).toEqual(['a\\b shot.png']);
  });

  it('is written plainly where that is read right', () => {
    expect(PLAIN.map((path) => mentionText(path).trimEnd())).toEqual([
      '@notes.md',
      '@my\\ plan\\ (v2).txt',
      '@Report\\ (1)',
      '@a:2',
      '@@home.txt',
      '@src/deep/er.ts',
    ]);
    expect(mentionText('what now?/')).toBe('@what\\ now?/');
    expect(mentionText('what now?')).toBe('@what\\ now\\? ');
  });

  it('is the project’s own when it is in a folder called ~, and not the one in the home folder', () => {
    const cwd = tempDir('mention-text');
    vi.stubEnv('HOME', tempDir('mention-text-home'));
    for (const [folder, text] of [
      [process.env.HOME as string, 'the one at home'],
      [join(cwd, '~'), 'the project’s'],
    ]) {
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, 'notes.md'), text);
    }
    expect(listMentionPaths(cwd)).toContain('~/notes.md');
    const text = pickedInTerminal(['~/notes.md'], '~/notes.md') ?? '';
    expect(text).toBe('@./~/notes.md ');
    expect(expandMentions(text, cwd, NO_RULES).blocks.join()).toContain('the project’s');
    expect(completeMention('@no', { start: 0 }, 3, '~/notes.md').value).toBe(text);
    expect(mentionText('~/notes.md')).toBe('@~/notes.md '); // a dropped file that is in the home folder
    vi.unstubAllEnvs();
  });

  it('ends before the punctuation of the sentence, also when the name ends in a backslash', () => {
    for (const path of ODD) expect(writtenPath(`${mentionText(path).slice(1).trimEnd()}.`), path).toBe(path);
  });
});

describe('a mention that goes on being typed', () => {
  it('finds what is in the folder that ./ says it starts from', () => {
    const paths = ['~/', '~/notes.md', 'src/'];
    const open = pickedInTerminal(paths, '~/') ?? '';
    expect(open).toBe('@./~/');
    const labels = createCompleter()(open, open.length, [], paths)?.items.map((i) => i.label);
    expect(labels).toEqual(['@~/', '@~/notes.md']);
    expect(completePaths(paths, './~/')).toEqual(['~/', '~/notes.md']);
    expect(completePaths(paths, './s')).toEqual(['src/', '~/notes.md']);
    expect(completePaths(paths, '~/')).toEqual([]); // the home folder's
  });

  it('finds what is below a folder whose name needs a backslash', () => {
    const paths = ['a\\b/', 'a\\b/notes.md', 'ab/other.md'];
    const open = mentionText('a\\b/');
    expect(open).toBe('@a\\\\b/');
    expect(createCompleter()(open, open.length, [], paths)?.items.map((i) => i.label)).toEqual([
      '@a\\b/',
      '@a\\b/notes.md',
    ]);
    const prefix = mentionAt(open, open.length)?.prefix ?? '';
    expect(completePaths(paths, prefix)).toEqual(['a\\b/', 'a\\b/notes.md']);
  });

  it('is looked for as it is read: a backslash belongs to the character after it', () => {
    expect(mentionAt('see @what\\ now\\?', 16)).toEqual({ start: 4, prefix: 'what now?' });
    // One that is still waiting for its character.
    expect(mentionAt('@my\\', 4)).toEqual({ start: 0, prefix: 'my\\' });
  });

  it('is not searched for again and again when it holds many backslashes', () => {
    const typed = `@${'\\a'.repeat(5000)} b`;
    const started = performance.now();
    expect(mentionAt(typed, typed.length)).toBeUndefined();
    expect(createCompleter()(typed, typed.length, [], ['a'])).toBeUndefined();
    expect(performance.now() - started).toBeLessThan(1000);
  });
});

describe('the @ file list', () => {
  it('leaves out a name with a line break, which no mention can hold', () => {
    const cwd = tempDir('mention-text');
    for (const name of ['one\ntwo.txt', 'one\rtwo.txt', 'one.txt']) writeFileSync(join(cwd, name), 'x');
    expect(listMentionPaths(cwd)).toEqual(['one.txt']);
  });
});
