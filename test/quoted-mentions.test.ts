import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { type Draft, prepareMessage, type Sender } from '../src/agent/ready';
import { planRevision } from '../src/agent/revise';
import { expandMentions, extractImages, namedInPiped, namedPaths, readImageMentions } from '../src/attachments';
import type { Rules } from '../src/settings';
import { complete } from '../src/ui/complete';
import { mentionsIn, pathsIn } from '../src/util/pathwords';
import { mentionAt } from '../web/src/composer';
import { quotedAfter } from '../web/src/quote';
import { tempDir } from './helpers';

const noRules: Rules = { allow: [], deny: [], ask: [] };
const PNG = Buffer.from('89504e470d0a1a0a', 'hex');
const SENDERS: [string, Sender][] = [
  ['the terminal', { barePaths: true }],
  ['a page', {}],
];

/** A project with two notes, a folder and two pictures, and a key in the (temp) home folder. */
function project(): string {
  const cwd = tempDir('quoted');
  writeFileSync(join(cwd, 'notes.md'), 'the notes');
  writeFileSync(join(cwd, 'mine.md'), 'my own file');
  writeFileSync(join(cwd, 'shot.png'), PNG);
  writeFileSync(join(cwd, 'mine.png'), PNG);
  mkdirSync(join(cwd, 'src'));
  writeFileSync(join(cwd, 'src', 'a.ts'), 'export {};');
  mkdirSync(join(homedir(), '.ssh'), { recursive: true });
  writeFileSync(join(homedir(), '.ssh', 'id_rsa'), 'SECRET KEY\n');
  return cwd;
}

const own = (text: string): Draft => ({ text, own: {} });

describe('the words on a quote line are somebody else’s', () => {
  it.each(SENDERS)('so %s attaches nothing they name: a secret, a file, a folder or a picture', (_, sender) => {
    const cwd = project();
    const said =
      'Compare @~/.ssh/id_rsa and @notes.md with @src/, @shot.png, shot.png and "shot.png". @gone/away.ts too.';
    const text = `${quotedAfter('', said)}why?`;
    const sent = prepareMessage(own(text), { cwd, rules: noRules }, sender);
    // Not even a note for the one that isn't there: nobody asked for it.
    expect(sent).toEqual({ text, ownWords: text });
  });

  it.each([
    ['with a space', '> see @notes.md'],
    ['without one', '>see @notes.md'],
    ['indented as far as Markdown lets it', '   > see @notes.md'],
    ['a quote in a quote', '> > see @notes.md'],
    ['a quote in a quote, close together', '>>see @notes.md'],
    ['in a block of code, where the line starts alike', '```\n> see @notes.md\n```'],
    ['after a line that ends as on Windows', 'Look:\r\n> see @notes.md\r\n'],
    ['after a line separator, which starts a line in a text box', 'Look:\u2028> see @notes.md'],
    ['past a line separator, which ends no line in Markdown', '> so\u2028see @notes.md'],
  ])('%s', (_, text) => {
    const cwd = project();
    expect(expandMentions(text, cwd, noRules)).toEqual({ text, files: [], blocks: [], skipped: [] });
    const pictures = text.replace('@notes.md', '@shot.png');
    expect(readImageMentions(pictures, cwd, noRules)).toMatchObject({ text: pictures, images: [], skipped: [] });
    const bare = text.replace('@notes.md', 'shot.png');
    expect(extractImages(bare, cwd, noRules)).toMatchObject({ text: bare, images: [], skipped: [] });
  });

  it.each([
    ['\n', 'a line feed'],
    ['\r\n', 'a Windows line end'],
  ])('and a mention on any other line is the owner’s, before the quote and after it (%j, %s)', (end) => {
    const cwd = project();
    const lines = ['Take @mine.md', '> not @notes.md', '> nor @shot.png', 'and @mine.png, or @gone/away.ts.'];
    const sent = prepareMessage(own(lines.join(end)), { cwd, rules: noRules }, {});
    expect(sent.images).toHaveLength(1);
    // The picture's name is swapped where it stands, with the quote as it was.
    expect(sent.ownWords).toBe([...lines.slice(0, 3), 'and [image: mine.png], or @gone/away.ts.'].join(end));
    expect(sent.text).toContain('my own file');
    expect(sent.text).not.toContain('the notes');
    expect(sent.notAttached).toBe('Not attached: gone/away.ts (not found in the project)');
  });

  it('while a > inside a line, or further in than a quote starts, quotes nothing', () => {
    const cwd = project();
    for (const text of ['is a > b in @notes.md?', '    > @notes.md', '- > @notes.md'])
      expect(expandMentions(text, cwd, noRules).files, text).toEqual(['notes.md']);
  });

  it('and a path the owner names in both places is attached for their own line', () => {
    const cwd = project();
    expect(expandMentions('> see @notes.md\n\nWhat does @notes.md say?', cwd, noRules).files).toEqual(['notes.md']);
  });

  it('keeps its places in a very long text', () => {
    const long = `${'> quoted @x.md '.repeat(2e5)}\n${'> @y.md\n'.repeat(2e5)}@mine.md`;
    expect([...mentionsIn(long)]).toEqual([{ start: long.length - 8, raw: 'mine.md' }]);
    expect([...pathsIn(long)]).toEqual([{ start: long.length - 8, end: long.length, raw: '@mine.md' }]);
  });
});

describe('a message with a quote that is sent again', () => {
  const quote = '> see @notes.md\n';
  /** The conversation after `text` was sent, as the revision reads it. */
  const after = (text: string) => ({
    messages: [
      { role: 'user', kind: 'owner', content: text, ownWords: text },
      { role: 'assistant', content: 'ok' },
    ],
    numbering: { turns: 0 },
  });
  const resend = (action: 'retry' | 'edit', text?: string) => {
    const cwd = project();
    const plan = planRevision(after(`${quote}why?`), { action, text });
    if (!plan.ok) throw new Error(plan.message);
    return prepareMessage({ text: plan.text, own: { unread: plan.unread } }, { cwd, rules: noRules }, {});
  };

  it('still attaches nothing the quote names', () => {
    expect(resend('retry').text).toBe(`${quote}why?`);
    expect(resend('edit', `${quote}why not?`).text).toBe(`${quote}why not?`);
  });

  it('attaches the same path once the owner names it on a line of their own', () => {
    expect(resend('edit', `${quote}why? I mean @notes.md`).text).toContain('the notes');
  });
});

describe('what a quote names, where paths are held back', () => {
  it('counts among the names of a text, so that nobody’s words are read for it', () => {
    expect([...namedPaths('> see @notes.md and shot.png')]).toEqual(expect.arrayContaining(['notes.md', 'shot.png']));
  });

  it('is not said to be left out of piped text', () => {
    const cwd = project();
    expect(namedInPiped('> see @notes.md and shot.png', cwd, new Set(), { barePaths: true })).toEqual([]);
    expect(namedInPiped('see @notes.md', cwd, new Set())).toHaveLength(1);
  });

  it('is no excuse for silence about the same name typed into piped text', () => {
    const cwd = project();
    const text = '> see @notes.md\nwhy?\n\n<input>\na letter, @notes.md\n</input>';
    const sent = prepareMessage(own(text), { cwd, rules: noRules }, {});
    expect(sent.notAttached).toContain('notes.md');
  });
});

describe('path completion', () => {
  it('is not offered on a quote line, in the page or the terminal, and is on the next', () => {
    for (const text of ['> see @no', '  > @no', 'Look:\n> > @no']) {
      expect(mentionAt(text, text.length), text).toBeUndefined();
      expect(complete(text, text.length, [], ['notes.md']), text).toBeUndefined();
    }
    const next = '> quoted\n@no';
    expect(mentionAt(next, next.length)).toEqual({ start: 9, prefix: 'no' });
    expect(complete(next, next.length, [], ['notes.md'])?.start).toBe(9);
  });
});
