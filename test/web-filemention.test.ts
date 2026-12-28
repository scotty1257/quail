import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { expandMentions, namedPaths } from '../src/attachments';
import { mentionText } from '../web/src/composer';
import { isPackage, MAX_MENTIONED_FILES } from '../web/src/desktop';
import { mentionsOf, namesOnly, sortDropped, withMentions } from '../web/src/filemention';
import { realTempDir } from './helpers';

const file = (name: string, type = '') => new File(['x'], name, { type });

/** What a drop carries, as a browser lists it once it is dropped: files, folders (a name that ends in /) and text. */
const items = (...dropped: (File | string)[]) =>
  dropped.map((d) => {
    if (typeof d === 'string' && !d.endsWith('/')) return { kind: 'string', getAsFile: () => null };
    const folder = typeof d === 'string';
    const entry = { isDirectory: folder, name: folder ? d.slice(0, -1) : d.name };
    return { kind: 'file', getAsFile: () => (folder ? file(d.slice(0, -1)) : d), webkitGetAsEntry: () => entry };
  }) as unknown as DataTransferItem[];

describe('what is dropped', () => {
  it('is pictures to attach, files to mention, and folders and packages to leave', () => {
    const png = file('shot.png', 'image/png');
    const notes = file('notes.md', 'text/markdown');
    const go = file('main.go');
    expect(sortDropped(items(png, notes, 'docs/', 'some text', go, 'photos.webp/', 'Letter.rtfd/'))).toEqual({
      pictures: [png],
      files: [notes, go],
      folders: ['docs', 'photos.webp'],
      packages: ['Letter.rtfd'],
    });
  });
});

describe('the mentions of dropped files', () => {
  /** What becomes of files at `paths`, one file for each. */
  const mentions = (paths: (string | undefined)[], folders: string[] = [], packages: string[] = []) => {
    const files = paths.map((p, i) => file(p?.split('/').at(-1) ?? `made${i}.txt`));
    return { files, ...mentionsOf({ files, folders, packages }, paths) };
  };

  it('are the paths the app gave, less the files that have none', () => {
    const got = mentions(['docs/a b.txt', undefined, '~/c.txt']);
    expect(got.paths).toEqual(['docs/a b.txt', '~/c.txt']);
    expect(got.pathless).toEqual([got.files[1]]);
    expect(got.refusal).toBeUndefined();
  });

  it('never hold a character that can’t be seen, or that ends the line or turns it round', () => {
    const odd = [
      'a\nb',
      'a\rb',
      'a\tb',
      'a\u0007b',
      'a\u009bb',
      'a\u2028b',
      'evil\u202etxt.sh',
      'a\u2066b',
      'x\u200fy',
    ];
    for (const path of [...odd, ...odd.map((name) => `docs ${name}/plain.txt`)]) {
      const { paths, refusal } = mentions(['fine.txt', path]);
      expect(paths, JSON.stringify(path)).toEqual(['fine.txt']);
      expect(refusal, JSON.stringify(path)).toContain('was not mentioned, because');
      // The sentence writes such a character out.
      expect(refusal).not.toMatch(/[\p{Cc}\p{Zl}\p{Zp}\u200f\u202e\u2066]/u);
    }
    expect(mentions(['evil\u202etxt.sh']).refusal).toBe(
      '“evil\\u202etxt.sh” was not mentioned, because its name or a folder’s has a character that can’t be seen or that breaks the line. Rename that, then drop it again.',
    );
    expect(mentions(['a\nb', 'c\nd']).refusal).toMatch(/^2 files were not mentioned, because /);
  });

  it('keep ordinary names in any language, and the narrow space in the name of a screen recording', () => {
    const names = [
      'Screen Recording 10.00.00\u202fAM.mov',
      'café 🐦.txt',
      '日本語 メモ.txt',
      "it's (1).csv",
      'a@b.txt',
    ];
    const { paths, refusal } = mentions(names);
    expect(paths).toEqual(names);
    expect(refusal).toBeUndefined();
  });

  it('are only of what the engine reads back as the same file', () => {
    // A mention's backslash belongs to the character after it, and the punctuation at its end to the sentence.
    for (const path of ['back\\slash.txt', 'what now?', 'wow!', 'et al.', 'a) b)', 'ends\\']) {
      const { paths, refusal } = mentions([path]);
      expect(paths, path).toEqual([]);
      expect(refusal, path).toContain('would be read as another');
    }
    expect(mentions(['Report (1)']).paths).toEqual(['Report (1)']);
  });

  it('are refused exactly when the engine would read them as another path', () => {
    const ends = ['', '.', ',', ';', ':', '!', '?', ')', '?)', ').', '))', '"', "'", ']', '>', '…', '~', '/x'];
    const starts = ['a', '(a', 'a b', '((a', 'a) b', '"a', '~a', 'a\\b', 'a\\ b', '@a', 'é', '~/a b', '/a (1)/b'];
    for (const path of starts.flatMap((start) => ends.map((end) => start + end))) {
      const isRead = [...namedPaths(mentionText(path))][0] === path;
      expect(mentions([path]).paths, path).toEqual(isRead ? [path] : []);
    }
  });

  it('attach, when they are sent, exactly the files that were dropped', () => {
    const cwd = realTempDir('dropped');
    const names = ['notes.md', 'my plan (v2).txt', "it's.txt", 'a@b.txt', '@home.txt', 'x\u202fy.txt', 'Report (1)'];
    const odd = ['what now?', 'back\\slash.txt', 'wow!', 'a:2', '-rf', '#1', '$HOME', '`ls`.txt', '"q".txt'];
    for (const name of [...names, ...odd]) writeFileSync(join(cwd, name), `this is ${name}`);
    // Those that a careless mention of the odd ones would name.
    for (const name of ['what now', 'backslash.txt', 'wow', 'a']) writeFileSync(join(cwd, name), 'another');
    const { paths } = mentionsOf({ files: [...names, ...odd].map((n) => file(n)), folders: [], packages: [] }, [
      ...names,
      ...odd,
    ]);
    expect(paths).toEqual([...names, 'a:2', '-rf', '#1', '$HOME', '`ls`.txt', '"q".txt']);
    const { value } = withMentions('Look at', 7, paths);
    const sent = expandMentions(value, cwd, { allow: [], deny: [], ask: [] });
    expect(sent.files).toEqual(paths);
    expect(sent.blocks.map((b) => /this is (.*)/.exec(b)?.[1])).toEqual(paths);
  });

  it('stop at a number one message has a use for, and say what was left out', () => {
    const all = Array.from({ length: 1234 }, (_, i) => file(`f${i}.txt`));
    const asked = all.slice(0, MAX_MENTIONED_FILES).map((f) => f.name);
    const { paths, refusal, pathless } = mentionsOf({ files: all, folders: [], packages: [] }, asked);
    expect(paths).toEqual(asked);
    expect(pathless).toEqual([]);
    expect(refusal).toBe(
      'Only the first 20 of 1,234 files were mentioned. To point Quail at all of them, write @ and the path of the folder they are in.',
    );
  });

  it('are not of a folder, which is dropped by itself to start a conversation there', () => {
    expect(mentions(['a.txt'], ['docs']).refusal).toBe(
      '“docs” was not mentioned, because it is a folder. Drop it by itself to start a conversation there.',
    );
    expect(mentions(['a.txt'], ['docs', 'src']).refusal).toBe(
      '2 folders were not mentioned. Drop one by itself to start a conversation there.',
    );
    expect(mentions(['a\nb'], ['do\ncs']).refusal).toMatch(
      /“a\\nb”.*“do\\ncs” was not mentioned, because it is a folder/,
    );
  });
});

describe('a package dropped on the app', () => {
  it('is said to be one, since Finder shows it as a file, and is not offered as a folder to open', () => {
    const said = (packages: string[], folders: string[] = []) =>
      mentionsOf({ files: [], folders, packages }, []).refusal;
    expect(said(['Letter.rtfd'])).toBe(
      '“Letter.rtfd” was not mentioned, because Finder shows it as a file but it is a folder. Drop the folder it is in by itself to start a conversation there.',
    );
    expect(said(['a.app', 'b.app'])).toBe(
      '2 packages were not mentioned, because Finder shows them as files but they are folders. Drop the folder they are in by itself to start a conversation there.',
    );
    expect(said(['a.app'], ['docs'])).toMatch(/^“docs” was not mentioned, because it is a folder\..* “a\.app” was not/);
  });

  it('is known by the usual endings, in any case, and by nothing else', () => {
    for (const name of ['Notes.app', 'NOTES.APP', 'Letter.rtfd', 'Plan.pages', 'Q3.numbers', 'Talk.key', 'a.xcodeproj'])
      expect(isPackage(name), name).toBe(true);
    for (const name of ['app', '.app', 'quail', 'my.project', 'site.com', 'app.d', 'pages', 'v1.2'])
      expect(isPackage(name), name).toBe(false);
  });
});

describe('mentions put in a message', () => {
  const put = (text: string, paths: string[], at = text.length) => {
    const { value, caret } = withMentions(text, at, paths);
    return `${value.slice(0, caret)}|${value.slice(caret)}`;
  };

  it('are written as a completed @ is, with the caret after the last one', () => {
    expect(put('', ['my notes.md'])).toBe(`${mentionText('my notes.md')}|`);
    expect(put('', ['a.txt', '~/b c.txt'])).toBe('@a.txt @~/b\\ c.txt |');
  });

  it('stand apart from the words on both sides', () => {
    expect(put('see', ['a.txt'])).toBe('see @a.txt |');
    expect(put('see ', ['a.txt'])).toBe('see @a.txt |');
    expect(put('see\n', ['a.txt'])).toBe('see\n@a.txt |');
    expect(put('see that', ['a.txt'], 4)).toBe('see @a.txt |that');
    expect(put('see  that', ['a.txt', 'b.txt'], 4)).toBe('see @a.txt @b.txt |that');
    expect(put('one\ntwo', ['a.txt', 'b.txt'], 3)).toBe('one @a.txt @b.txt |\ntwo');
    // No such space ends a word for the engine, so an @ right after it would be no mention.
    expect(put('voilà\u00a0', ['a.txt'])).toBe('voilà\u00a0 @a.txt |');
  });

  it('go below a quote the caret stands in, since what a quote line names is not the owner’s to mention', () => {
    const paths = ['a.txt', 'b.txt'];
    const quote = '> one\n> two';
    // Anywhere on its lines, the start and the end of one too.
    for (const at of [0, 1, 5, 6, 9, quote.length]) expect(put(quote, paths, at)).toBe(`${quote}\n@a.txt @b.txt |`);
    expect(put('Hi\n> one\nand so on', ['a.txt'], 5)).toBe('Hi\n> one\n@a.txt |\nand so on');
    expect(put('> one\n\nand so on', ['a.txt'], 2)).toBe('> one\n@a.txt |\n\nand so on');
    for (const line of ['>one', '   > one', '>', '>> one']) expect(put(line, ['a.txt'])).toBe(`${line}\n@a.txt |`);
  });

  it('go where the caret is on the line under a quote, where Quote leaves it, and on any other line with a >', () => {
    expect(put('> one\n', ['a.txt'])).toBe('> one\n@a.txt |');
    expect(put('> one\n\n', ['a.txt'])).toBe('> one\n\n@a.txt |');
    expect(put('> one\n\n> two', ['a.txt'], 6)).toBe('> one\n@a.txt |\n> two');
    expect(put('\n> one', ['a.txt'], 0)).toBe('@a.txt |\n> one');
    for (const line of ['a > b', '    > code']) expect(put(line, ['a.txt'])).toBe(`${line} @a.txt |`);
  });
});

describe('text that comes with dropped files', () => {
  it('is known when it only names them', () => {
    const files = [file('a b.txt'), file('c.md')];
    for (const words of ['a b.txt', 'a b.txt\nc.md\n', '/Users/me/c.md', 'file:///Users/me/a%20b.txt'])
      expect(namesOnly(words, files), words).toBe(true);
    for (const words of ['Read a b.txt', 'a b.txt\nthen this', 'd.md'])
      expect(namesOnly(words, files), words).toBe(false);
  });
});
