import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Connection } from '../web/src/connection';
import type { DesktopBridge, DesktopCommand } from '../web/src/desktop';
import { diffOpen, parsePatch, setDiffOpen, subscribeDiff, toggleDiff } from '../web/src/diffpane';
import type { Mode } from '../web/src/pickers';
import type { Conversations } from '../web/src/store';
import { emptyConversation } from '../web/src/store';
import { sidePanes } from '../web/src/terminal/pane';
import { Conversation } from '../web/src/views/Conversation';
import { DiffBody, DiffPane } from '../web/src/views/Diff';

const lines = (...l: string[]) => `${l.join('\n')}\n`;

describe('parsePatch', () => {
  it('reads a modified file, numbering each line from its hunk header', () => {
    const [file, ...rest] = parsePatch(
      lines(
        'diff --git a/src/a.ts b/src/a.ts',
        'index 1111111..2222222 100644',
        '--- a/src/a.ts',
        '+++ b/src/a.ts',
        '@@ -10,3 +10,3 @@ function a() {',
        ' keep',
        '-old',
        '+new',
        '\\ No newline at end of file',
        ' tail',
      ),
    );
    expect(rest).toEqual([]);
    expect(file).toEqual({
      path: 'src/a.ts',
      status: 'modified',
      added: 1,
      removed: 1,
      lines: [
        { kind: 'hunk', text: '@@ -10,3 +10,3 @@ function a() {' },
        { kind: 'context', text: 'keep', oldNo: 10, newNo: 10 },
        { kind: 'del', text: 'old', oldNo: 11 },
        { kind: 'add', text: 'new', newNo: 11 },
        { kind: 'context', text: 'tail', oldNo: 12, newNo: 12 },
      ],
    });
  });

  it('reads added, deleted, renamed and binary files, one per part of the patch', () => {
    const files = parsePatch(
      lines(
        'diff --git a/new file.txt b/new file.txt',
        'new file mode 100644',
        'index 0000000..1111111',
        '--- /dev/null',
        '+++ b/new file.txt',
        '@@ -0,0 +1,2 @@',
        '+one',
        '+two',
        'diff --git a/gone.txt b/gone.txt',
        'deleted file mode 100644',
        '--- a/gone.txt',
        '+++ /dev/null',
        '@@ -1 +0,0 @@',
        '-bye',
        'diff --git a/old/name.ts b/new/name.ts',
        'similarity index 90%',
        'rename from old/name.ts',
        'rename to new/name.ts',
        '--- a/old/name.ts',
        '+++ b/new/name.ts',
        '@@ -1,2 +1,2 @@',
        ' same',
        '-was',
        '+is',
        'diff --git a/logo.png b/logo.png',
        'index 1111111..2222222 100644',
        'Binary files a/logo.png and b/logo.png differ',
      ),
    );
    expect(files.map((f) => [f.path, f.status, f.added, f.removed, f.oldPath])).toEqual([
      ['new file.txt', 'added', 2, 0, undefined],
      ['gone.txt', 'deleted', 0, 1, undefined],
      ['new/name.ts', 'renamed', 1, 1, 'old/name.ts'],
      ['logo.png', 'binary', 0, 0, undefined],
    ]);
    expect(files[0].lines.slice(1)).toEqual([
      { kind: 'add', text: 'one', newNo: 1 },
      { kind: 'add', text: 'two', newNo: 2 },
    ]);
    expect(files[1].lines[1]).toEqual({ kind: 'del', text: 'bye', oldNo: 1 });
    expect(files[3].lines).toEqual([]);
  });

  it('reads a rename with no changes, and a path git quoted', () => {
    const files = parsePatch(
      lines(
        'diff --git a/a.txt b/b.txt',
        'similarity index 100%',
        'rename from a.txt',
        'rename to b.txt',
        'diff --git "a/caf\\303\\251.txt" "b/caf\\303\\251.txt"',
        '--- "a/caf\\303\\251.txt"',
        '+++ "b/caf\\303\\251.txt"',
        '@@ -1 +1 @@',
        '-a',
        '+b',
      ),
    );
    expect(files.map((f) => [f.path, f.status, f.oldPath])).toEqual([
      ['b.txt', 'renamed', 'a.txt'],
      ['café.txt', 'modified', undefined],
    ]);
  });

  it('reads nothing from an empty patch, and keeps the lines of a patch cut mid-file', () => {
    expect(parsePatch('')).toEqual([]);
    const [file] = parsePatch('diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1,9 +1,9 @@\n x\n-y');
    expect(file.lines.map((l) => l.kind)).toEqual(['hunk', 'context', 'del']);
  });
});

describe('which conversations show their changes', () => {
  beforeEach(() => setDiffOpen('a', false));

  it('toggles per conversation and tells subscribers', () => {
    const heard = vi.fn();
    const stop = subscribeDiff(heard);
    expect(diffOpen('a')).toBe(false);
    expect(toggleDiff('a')).toBe(true);
    expect(diffOpen('a')).toBe(true);
    expect(diffOpen('b')).toBe(false);
    setDiffOpen('a', true);
    expect(heard).toHaveBeenCalledTimes(1);
    expect(toggleDiff('a')).toBe(false);
    stop();
    toggleDiff('a');
    expect(heard).toHaveBeenCalledTimes(2);
  });

  it('stacks the changes under the viewer and above the terminal', () => {
    const none = { viewer: false, mockups: false, diff: false, terminal: false };
    expect(sidePanes({ ...none, viewer: true, diff: true, terminal: true })).toEqual(['viewer', 'diff', 'terminal']);
    expect(sidePanes({ ...none, diff: true })).toEqual(['diff']);
    expect(sidePanes({ ...none, diff: true, terminal: true })).toEqual(['diff', 'terminal']);
  });
});

describe('the changes pane', () => {
  const patch = lines(
    'diff --git a/a.txt b/a.txt',
    '--- a/a.txt',
    '+++ b/a.txt',
    '@@ -1 +1 @@',
    '-v1',
    '+v2',
    'diff --git a/x.ts b/y.ts',
    'similarity index 90%',
    'rename from x.ts',
    'rename to y.ts',
  );

  it('shows each file with its counts, its lines and their numbers', () => {
    const out = renderToStaticMarkup(createElement(DiffBody, { reply: { heading: 'Changes this session', patch } }));
    expect(out).toContain('Changes this session');
    expect(out).toContain('<details class="diff-file" open="" data-diff-path="a.txt">');
    expect(out).toContain('a.txt');
    expect(out).toMatch(/\+1<\/span>.*−1<\/span>/s);
    expect(out).toMatch(/class="diff-line diff-del".*-v1/s);
    expect(out).toMatch(/class="diff-line diff-add".*\+v2/s);
    expect(out).toContain('renamed from x.ts');
    expect(out).not.toContain('role="alert"');
    expect(out).not.toContain('Too large');
  });

  it('says only its heading when there is nothing to show', () => {
    const out = renderToStaticMarkup(
      createElement(DiffBody, { reply: { heading: 'No changes this session', patch: '' } }),
    );
    expect(out).toContain('No changes this session');
    expect(out).not.toContain('diff-file');
  });

  it('says when later files were left out', () => {
    const out = renderToStaticMarkup(
      createElement(DiffBody, { reply: { heading: 'Changes this session', patch, truncated: true } }),
    );
    expect(out).toContain('Too large to show whole here');
  });

  it('starts out reading the changes, with its controls in the bar', () => {
    const connection = { request: () => new Promise(() => {}) } as unknown as Connection;
    const out = renderToStaticMarkup(
      createElement(DiffPane, { connection, sessionId: 's', busy: false, onClose: () => {}, focusAfter: () => null }),
    );
    expect(out).toContain('<section class="diff-pane" aria-label="Changes">');
    expect(out).toContain('This session');
    expect(out).toContain('Last turn');
    expect(out).toContain('aria-label="Refresh the changes"');
    expect(out).toContain('aria-label="Close the changes"');
    expect(out).toContain('Reading the changes…');
  });
});

describe('the conversation page and its changes', () => {
  const connection = {
    onEvent: () => () => {},
    request: () => new Promise(() => {}),
    engineVersion: '0.4.0',
  } as unknown as Connection;
  const page = (mode: Mode, sessionId = 's') => {
    const state = emptyConversation({ cwd: '/work/app', mode });
    const conversations = { subscribe: () => () => {}, get: () => state, resets: () => 0 } as unknown as Conversations;
    return renderToStaticMarkup(createElement(Conversation, { connection, conversations, sessionId }));
  };

  beforeEach(() => setDiffOpen('s', false));
  afterEach(() => {
    setDiffOpen('s', false);
    vi.unstubAllGlobals();
  });

  it('offers the changes in code and work mode, in quail web too, and shows the pane once open', () => {
    for (const mode of ['code', 'work'] as const) {
      const closed = page(mode);
      expect(closed).toContain('aria-label="Show the changes"');
      expect(closed).not.toContain('diff-pane');
    }
    setDiffOpen('s', true);
    const open = page('code');
    expect(open).toContain('aria-label="Hide the changes"');
    expect(open).toMatch(
      /<div class="conversation-side" style="[^"]*"><section class="diff-pane" aria-label="Changes">/,
    );
    expect(page('code', 'other')).not.toContain('diff-pane');
  });

  it('offers no changes in chat, which has no project folder', () => {
    setDiffOpen('s', true);
    const out = page('chat');
    expect(out).not.toContain('the changes');
    expect(out).not.toContain('diff-pane');
  });

  it('names the shortcut only in the app', () => {
    expect(page('code')).not.toContain('⌃⇧G');
    vi.stubGlobal('quailDesktop', { onCommand: (_fn: (c: DesktopCommand) => void) => () => {} } as DesktopBridge);
    expect(page('code')).toContain('⌃⇧G');
  });
});
