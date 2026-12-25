import { stripVTControlCharacters } from 'node:util';
import { describe, expect, it } from 'vitest';
import type { Conflict } from '../src/git/fileside';
import { conflictEffects } from '../src/interaction/conflictpatch';
import { conflictKey, conflictOptions, conflictPatch, renderConflicts } from '../src/ui/conflict';
import { APPROVAL_GRACE_MS } from '../src/ui/typeahead';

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
