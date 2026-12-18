import { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Block } from '../src/interaction/blocks';
import { type DiffScope, diffFocus, diffOpen, matchDiffPath, setDiffOpen, showDiffFile } from '../web/src/diffpane';
import type { DiffReply } from '../web/src/views/Diff';
import { FakeEvent, type FakeNode, installFakeWindow } from './fake-dom';

/*
 * A change chip opens the Changes pane at its file: the chip under a turn's steps asks for the file, and the pane,
 * once it has read the changes, scrolls to it and gives its heading the focus. React's client renderer on a fake
 * document, with an engine whose replies the test hands back.
 */

const win = installFakeWindow();
let createRoot: typeof import('react-dom/client').createRoot;
let Transcript: typeof import('../web/src/views/Transcript').Transcript;
let DiffPane: typeof import('../web/src/views/Diff').DiffPane;
const mounted: { root: Root; node: FakeNode }[] = [];

beforeAll(async () => {
  ({ createRoot } = await import('react-dom/client'));
  ({ Transcript } = await import('../web/src/views/Transcript'));
  ({ DiffPane } = await import('../web/src/views/Diff'));
});

afterEach(async () => {
  for (const { root, node } of mounted.splice(0)) {
    await act(async () => root.unmount());
    node.parentNode?.removeChild(node);
  }
  setDiffOpen('s1', false);
});

afterAll(() => vi.unstubAllGlobals());

async function mount(element: ReturnType<typeof createElement>) {
  const node = win.document.createElement('div');
  win.document.body.appendChild(node);
  const root = createRoot(node as unknown as Element);
  mounted.push({ root, node });
  await act(async () => root.render(element));
  return node;
}

const click = (target: FakeNode) =>
  act(async () => {
    target.dispatchEvent(new FakeEvent('click'));
  });

const edit = (id: string, turnId: string, label: string): Block => ({
  id,
  kind: 'tool',
  turnId,
  callId: id,
  name: 'edit_file',
  label,
  state: 'done',
  summary: '+2 -1',
});
const said = (id: string, turnId: string, text: string): Block => ({ id, kind: 'user', turnId, text }) as Block;

/** An engine that answers session.diff when the test says, recording the scope of each ask. */
function fakeEngine() {
  const asked: { scope: DiffScope; answer: (reply: DiffReply) => Promise<void> }[] = [];
  const connection = {
    request: (_method: string, params: { scope: DiffScope }) =>
      new Promise((resolve) => {
        asked.push({ scope: params.scope, answer: (reply) => act(async () => resolve(reply)) });
      }),
  };
  return { asked, connection };
}

const patch = (...paths: string[]) =>
  paths.map((p) => `diff --git a/${p} b/${p}\n--- a/${p}\n+++ b/${p}\n@@ -1 +1 @@\n-a\n+b\n`).join('');

describe('a change chip', () => {
  it("opens the conversation's Changes pane at its file: the last turn's for the newest turn, else the session's", async () => {
    const blocks = [
      said('u1', 't1', 'Fix the parser'),
      edit('e1', 't1', 'src/parser.ts'),
      said('u2', 't2', 'And the lexer'),
      edit('e2', 't2', 'src/lexer.ts'),
    ];
    const page = await mount(
      createElement(Transcript, { blocks, onAnswer: async () => true, mode: 'code', session: 's1' }),
    );
    const chips = page.querySelectorAll('button.tool-change');
    expect(chips.map((c) => c.getAttribute('title'))).toEqual(['src/parser.ts', 'src/lexer.ts']);
    expect(diffOpen('s1')).toBe(false);
    await click(chips[1]);
    expect(diffOpen('s1')).toBe(true);
    expect(diffFocus('s1')).toMatchObject({ path: 'src/lexer.ts', scope: 'turn' });
    await click(chips[0]);
    expect(diffFocus('s1')).toMatchObject({ path: 'src/parser.ts', scope: 'session' });
  });
});

describe('the Changes pane asked for a file', () => {
  const pane = (connection: unknown) =>
    mount(
      createElement(DiffPane, { connection: connection as never, sessionId: 's1', busy: false, onClose: () => {} }),
    );
  const focused = () => win.document.activeElement;

  it('opens on the scope asked for, and once read, puts the focus on that file’s heading', async () => {
    showDiffFile('s1', 'src/lexer.ts', 'turn');
    const engine = fakeEngine();
    const node = await pane(engine.connection);
    expect(engine.asked.map((a) => a.scope)).toEqual(['turn']);
    await engine.asked[0].answer({
      heading: 'Changes since the start of “And the lexer”',
      patch: patch('src/parser.ts', 'src/lexer.ts'),
    });
    const file = node.querySelector('[data-diff-path="src/lexer.ts"]');
    expect(file?.hasAttribute('open')).toBe(true);
    expect(focused()).toBe(file?.querySelector('summary'));
    // The ask is done: a later reading leaves the focus where the owner puts it.
    expect(diffFocus('s1')).toBeUndefined();
  });

  it('reads again when it is already open, so a file a running turn just changed is there', async () => {
    const engine = fakeEngine();
    const node = await pane(engine.connection);
    await engine.asked[0].answer({ heading: 'Changes this session', patch: patch('src/lexer.ts') });
    await act(async () => showDiffFile('s1', 'src/lexer.ts', 'session'));
    expect(engine.asked.map((a) => a.scope)).toEqual(['session', 'session']);
    // Nothing moves on what it showed before the ask: that may be from before the edit.
    expect(focused()).not.toBe(node.querySelector('[data-diff-path="src/lexer.ts"]')?.querySelector('summary'));
    await engine.asked[1].answer({ heading: 'Changes this session', patch: patch('src/parser.ts', 'src/lexer.ts') });
    expect(focused()).toBe(node.querySelector('[data-diff-path="src/lexer.ts"]')?.querySelector('summary'));
  });

  it('switches to the scope asked for when it shows the other', async () => {
    const engine = fakeEngine();
    const node = await pane(engine.connection);
    await engine.asked[0].answer({ heading: 'Changes this session', patch: patch('src/lexer.ts') });
    await act(async () => showDiffFile('s1', 'src/lexer.ts', 'turn'));
    expect(engine.asked.map((a) => a.scope)).toEqual(['session', 'turn']);
    await engine.asked[1].answer({ heading: 'Changes since the start of “x”', patch: patch('src/lexer.ts') });
    expect(focused()).toBe(node.querySelector('[data-diff-path="src/lexer.ts"]')?.querySelector('summary'));
  });

  it('forgets the ask when the pane is closed, so it does not jump to the file the next time it opens', () => {
    showDiffFile('s1', 'src/lexer.ts', 'turn');
    setDiffOpen('s1', false);
    expect(diffFocus('s1')).toBeUndefined();
  });
});

describe("finding a chip's file in the patch", () => {
  it('takes the same path, or the one that ends with it, as git names a file from the top of the repository', () => {
    const paths = ['web/src/views/Diff.tsx', 'src/parser.ts', 'README.md'];
    expect(matchDiffPath(paths, 'src/parser.ts')).toBe('src/parser.ts');
    expect(matchDiffPath(paths, 'src/views/Diff.tsx')).toBe('web/src/views/Diff.tsx');
    expect(matchDiffPath(paths, '/home/me/app/README.md')).toBe('README.md');
    // A name that only shares the end of a word is no match.
    expect(matchDiffPath(paths, 'ME.md')).toBeUndefined();
    expect(matchDiffPath(paths, 'src/lexer.ts')).toBeUndefined();
  });
});
