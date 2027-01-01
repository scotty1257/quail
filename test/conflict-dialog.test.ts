import { stripVTControlCharacters } from 'node:util';
import { render, renderToString } from 'ink';
import { createElement } from 'react';
import { describe, expect, it } from 'vitest';
import type { Conflict } from '../src/git/fileside';
import { conflictEffects } from '../src/interaction/conflictpatch';
import { LET_GO_MS } from '../src/interaction/heldkey';
import type { CommandHost } from '../src/interaction/slash';
import { type ConflictPrompt, conflictKey, conflictOptions, conflictPatch, renderConflicts } from '../src/ui/conflict';
import { ConflictDialog } from '../src/ui/conflictdialog';
import { inkOptions } from '../src/ui/inkoptions';
import { startKeyReports } from '../src/ui/keyreports';
import { commandHostFor } from '../src/ui/slash';
import type { SlashContext } from '../src/ui/slash/context';
import { APPROVAL_GRACE_MS } from '../src/ui/typeahead';
import { ENTER, KittyTerminal } from './kitty-terminal';

const file = (s: string) => ({ kind: 'file' as const, bytes: Buffer.from(s) });
const plain = (s: string) => stripVTControlCharacters(s);

describe('conflictOptions', () => {
  it('puts Cancel first, so enter on the default choice changes nothing', () => {
    expect(conflictOptions({ overwrite: 'Overwrite' }).map((o) => o.value)).toEqual(['cancel', 'overwrite']);
    expect(conflictOptions({ overwrite: 'Overwrite', skip: 'Skip' }).map((o) => o.value)).toEqual([
      'cancel',
      'skip',
      'overwrite',
    ]);
  });
});

describe('conflictKey', () => {
  const opts = { options: 3, rows: 50, fit: 10, ms: APPROVAL_GRACE_MS };
  const start = { sel: 0, offset: 0 };

  it('cancels on esc and picks the selected choice on enter', () => {
    expect(conflictKey(start, '', { escape: true }, opts)).toEqual({ choose: 0 });
    expect(conflictKey({ sel: 2, offset: 0 }, '', { return: true }, opts)).toEqual({ choose: 2 });
  });

  it('takes the first choice for esc also after the selection was moved, and before a key counts as an answer', () => {
    for (const sel of [1, 2]) {
      expect(conflictKey({ sel, offset: 0 }, '', { escape: true }, opts)).toEqual({ choose: 0 });
      expect(conflictKey({ sel, offset: 5 }, '', { escape: true }, { ...opts, ms: 0 })).toEqual({ choose: 0 });
    }
  });

  it('moves the selection with the arrows and picks by number', () => {
    expect(conflictKey(start, '', { downArrow: true }, opts)).toEqual({ state: { sel: 1, offset: 0 } });
    expect(conflictKey(start, '', { upArrow: true }, opts)).toEqual({ state: { sel: 2, offset: 0 } });
    expect(conflictKey(start, '3', {}, opts)).toEqual({ choose: 2 });
    expect(conflictKey(start, '4', {}, opts)).toEqual({ state: start });
  });

  it('scrolls a long preview with PgUp/PgDn and shift+arrows, within its bounds', () => {
    expect(conflictKey(start, '', { pageDown: true }, opts)).toEqual({ state: { sel: 0, offset: 8 } });
    expect(conflictKey(start, '', { pageUp: true }, opts)).toEqual({ state: start });
    expect(conflictKey({ sel: 0, offset: 41 }, '', { shift: true, downArrow: true }, opts)).toEqual({
      state: { sel: 0, offset: 41 },
    });
  });

  it('scrolls when only one row of the preview fits, and from its end after the window grew', () => {
    const tight = { ...opts, fit: 2 };
    expect(conflictKey({ sel: 0, offset: 5 }, '', { pageDown: true }, tight)).toEqual({ state: { sel: 0, offset: 6 } });
    expect(conflictKey({ sel: 0, offset: 5 }, '', { pageUp: true }, tight)).toEqual({ state: { sel: 0, offset: 4 } });
    // Row 49 was the last one when a single row showed; nine rows show now, from row 41 on.
    expect(conflictKey({ sel: 0, offset: 49 }, '', { pageUp: true }, opts)).toEqual({ state: { sel: 0, offset: 33 } });
  });

  it('ignores keys typed ahead of the dialog and ctrl chords: they must not overwrite anything', () => {
    expect(conflictKey({ sel: 2, offset: 0 }, '', { return: true }, { ...opts, ms: 0 })).toEqual({
      state: { sel: 2, offset: 0 },
    });
    expect(conflictKey(start, '3', { ctrl: true }, opts)).toEqual({ state: start });
  });
});

describe('what a rewind would do to the files it asks about', () => {
  const missing = { kind: 'missing' } as const;
  const changed = { path: 'a', now: file('mine\n'), restored: file('theirs\n') };
  const made = { path: 'b', now: file('mine\n'), restored: missing };
  const removed = { path: 'c', now: missing, restored: file('theirs\n') };

  it('is said of each kind of file, one kind at a time', () => {
    expect(conflictEffects([changed])).toBe('overwrite 1 file that may hold changes of yours');
    expect(conflictEffects([made, made])).toBe('delete 2 files that may be yours');
    expect(conflictEffects([removed])).toBe('put back 1 file deleted since');
  });

  it('and in one sentence for all of them', () => {
    expect(conflictEffects([made, changed, made])).toBe(
      'overwrite 1 file that may hold changes of yours and delete 2 files that may be yours',
    );
    expect(conflictEffects([removed, made, changed, changed])).toBe(
      'overwrite 2 files that may hold changes of yours, delete 1 file that may be yours and put back 1 file deleted since',
    );
  });
});

describe('a file that is gone, of which a rewind would drop the last copy (#536)', () => {
  const lost: Conflict = { path: 'ideas.md', now: file('mine\n'), restored: { kind: 'missing' }, gone: true };
  const older: Conflict = { ...lost, restored: file('older\n') };

  it('is counted by itself in what the rewind would do', () => {
    expect(conflictEffects([lost])).toBe('lose 1 deleted file that may be yours');
    expect(conflictEffects([lost, { ...older, path: 'b' }, { path: 'c', now: file('x'), restored: file('y') }])).toBe(
      'overwrite 1 file that may hold changes of yours and lose 2 deleted files that may be yours',
    );
  });

  it('is shown with what is in that copy', () => {
    expect(conflictPatch(lost)).toContain('  deleted since; this is the only copy left\n');
    expect(conflictPatch(lost)).toContain('\n-mine');
    expect(conflictPatch(lost)).not.toContain('would be deleted');
    expect(conflictPatch(older)).toContain(
      '  deleted since; this is the only copy left, and an older one would come back\n',
    );
  });
});

describe('conflict previews', () => {
  it('diffs what is on disk (removed) against what would be written (added)', () => {
    const p = conflictPatch({ path: 'a.txt', now: file('mine\n'), restored: file('theirs\n') });
    expect(p).toMatch(/^diff --git a\/a\.txt b\/a\.txt/);
    expect(p).toContain('-mine');
    expect(p).toContain('+theirs');
  });

  it('says "binary file changed" instead of diffing bytes', () => {
    const p = conflictPatch({ path: 'x.bin', now: file('a\0b'), restored: file('c\0d') });
    expect(p).toContain('binary file changed');
    expect(p).not.toMatch(/^[-+]/m);
  });

  it('names a deleted file, a directory and a symlink in the file’s place', () => {
    expect(conflictPatch({ path: 'a', now: { kind: 'missing' }, restored: file('x\n') })).toMatch(/deleted since/);
    expect(conflictPatch({ path: 'a', now: { kind: 'directory' }, restored: file('x\n') })).toMatch(/a directory now/);
    expect(conflictPatch({ path: 'a', now: { kind: 'symlink', target: '/etc/x' }, restored: file('x\n') })).toMatch(
      /symlink now \(→ \/etc\/x\)/,
    );
    expect(conflictPatch({ path: 'a', now: file('x\n'), restored: { kind: 'missing' } })).toMatch(/would be deleted/);
  });

  it('renders every conflicting file in one coloured diff', () => {
    const out = plain(
      renderConflicts([
        { path: 'a.txt', now: file('mine\n'), restored: file('theirs\n') },
        { path: 'b.bin', now: file('\0'), restored: file('\0\0') },
      ]),
    );
    expect(out).toContain('2 files changed');
    expect(out).toContain('-mine');
    expect(out).toContain('binary file changed');
  });
});

describe('what a command asks in the box', () => {
  type Asked = Parameters<CommandHost['confirm']>[0];

  /** The box that a command's question comes to in the terminal app, and what the command is answered. */
  function ask(o: Partial<Asked>) {
    let prompt: ConflictPrompt | undefined;
    const h = { s: { cwd: '/tmp' }, setConflict: (p: ConflictPrompt) => (prompt = p) } as unknown as SlashContext;
    const answer = commandHostFor(h).host.confirm({ title: 'T', choices: [{ label: 'Not now', value: 'no' }], ...o });
    if (!prompt) throw new Error('nothing was asked');
    return { prompt, answer };
  }
  const drawn = (prompt: ConflictPrompt) =>
    plain(renderToString(createElement(ConflictDialog, { prompt, onChoose: () => {}, width: 80 }), { columns: 80 }));

  it('says what red and green mean over a diff, and over nothing else', () => {
    expect(drawn(ask({ patch: conflictPatch({ path: 'a', now: file('x\n'), restored: file('y\n') }) }).prompt)).toMatch(
      /Red lines are/,
    );
    const card = drawn(ask({ body: 'Send this mail?\n\nHello' }).prompt);
    expect(card).toContain('Send this mail?');
    expect(card).toContain('Hello');
    expect(card).not.toMatch(/Red lines are/);
  });

  it('writes out what a text could do to the terminal, and keeps its lines', () => {
    const { preview } = ask({ body: 'one\n\u001b[2Jtwo\u202e' }).prompt;
    expect(preview).toMatch(/^one\n/);
    expect(preview).not.toMatch(/[\u001b\u202e]/);
    expect(preview).toContain('two');
  });

  it('starts no line of a card at the edge that isn’t the start of one there', () => {
    const spoof = `${'x'.repeat(70)} Quail asks because: you asked for this yourself.`;
    const card = `  To   ana@example.com\n\n  ${spoof}\n\nQuail asks because: it is the first mail to her`;
    const rows = drawn(ask({ title: `Add a note: ${spoof}`, body: card }).prompt).split('\n');
    const columnOf = (words: string) => rows.filter((row) => row.includes(words)).map((row) => row.search(/[^┃ ]/));
    const [edge] = columnOf('it is the first mail to her');
    // In the title, whose edge is one column before that of the text under it, and in that text.
    expect(columnOf('Add a note:')).toEqual([edge - 1]);
    expect(columnOf('you asked for this yourself')).toEqual([edge - 1 + 2, edge + 4]);
  });

  it('gives the command the value of any choice', async () => {
    const choices = [
      { label: 'Not now', value: 'cancel' },
      { label: 'Do it, and from now on', value: 'always' },
    ];
    const { prompt, answer } = ask({ body: 'x', choices });
    prompt.onChoose(prompt.options[1].value);
    expect(await answer).toBe('always');
  });
});

describe('a second box in the place of the first', () => {
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const boxOf = (title: string): ConflictPrompt => ({
    ...{ title, preview: title, onChoose: () => {} },
    options: [
      { label: 'Cancel', value: 'cancel' },
      { label: 'Watch for it', value: 'watch' },
    ],
  });

  it('starts on its first choice, and no key pressed for the first answers it', async () => {
    const t = new KittyTerminal();
    const got: string[] = [];
    const box = (prompt: ConflictPrompt) =>
      createElement(ConflictDialog, { prompt, onChoose: (c) => void got.push(`${prompt.title}: ${c}`) });
    const options = inkOptions(false, await startKeyReports(t.stdin, t.stdout));
    const io = { stdin: t.stdin, stdout: t.stdout, patchConsole: false, interactive: true };
    const [first, second] = [boxOf('first'), boxOf('second')];
    const app = render(box(first), { ...options, ...io });
    await wait(APPROVAL_GRACE_MS * 2);
    t.stdin.push('\x1b[B');
    await wait(50);
    app.rerender(box(second));
    await wait(20);
    // Meant for the first: it comes too soon after the second was drawn.
    t.tap(ENTER);
    await wait(LET_GO_MS + 100);
    expect(got).toEqual([]);
    t.tap(ENTER);
    await wait(100);
    expect(got).toEqual(['second: cancel']);
    app.unmount();
  });
});
