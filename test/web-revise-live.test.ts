import { act, createElement } from 'react';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Block } from '../src/interaction/blocks';
import { type ComposerController, createComposer } from '../web/src/composing';
import { installFakeWindow } from './fake-dom';

/*
 * Edit through a real composer in a running page: React's client renderer on a fake document, so the hook's
 * subscription to the composer runs as it does in the browser. Edit fills the box, Enter sends in its place, and the
 * box gets back what it held before.
 */

const win = installFakeWindow();
let createRoot: typeof import('react-dom/client').createRoot;
let useRevisions: typeof import('../web/src/views/Revise').useRevisions;
beforeAll(async () => {
  ({ createRoot } = await import('react-dom/client'));
  ({ useRevisions } = await import('../web/src/views/Revise'));
});
afterAll(() => vi.unstubAllGlobals());

const BLOCKS: Block[] = [{ id: 'u1', kind: 'user', turnId: 't1', text: 'Fix the parser', turn: 1 }];

type Revisions = ReturnType<typeof useRevisions>;

/** Runs the hook on the page and hands what it returned to `keep` on every draw. */
function Probe(p: { connection: unknown; composer: ComposerController; keep: (r: Revisions) => void }) {
  p.keep(
    useRevisions({
      connection: p.connection as never,
      sessionId: 's1',
      blocks: BLOCKS,
      busy: false,
      onError: () => {},
      composer: p.composer,
    }),
  );
  return null;
}

describe('Edit through the composer', () => {
  it('fills the box, sends in its place, then gives back what the box held', async () => {
    const requests: [string, unknown][] = [];
    const connection = {
      request: async (method: string, params: unknown) => {
        requests.push([method, params]);
        return {};
      },
    };
    const composer: ComposerController = createComposer({ connection: connection as never, onError: () => {} });
    composer.setContext({ sessionId: 's1', busy: false, held: false, queue: [] });
    let revisions: Revisions | undefined;
    const keep = (r: Revisions) => {
      revisions = r;
    };
    const root = createRoot(win.document.createElement('div') as unknown as Element);
    await act(async () => root.render(createElement(Probe, { connection, composer, keep })));
    composer.type('my unsent note');
    const edit = revisions?.actionsFor(BLOCKS[0] as never).find((a) => a.id === 'edit');
    await act(async () => edit && 'onAct' in edit && edit.onAct());
    expect(composer.getSnapshot().text).toBe('Fix the parser');
    await act(async () => composer.type('Fix the lexer'));
    await act(async () => composer.submit());
    expect(requests).toEqual([['session.revise', { sessionId: 's1', action: 'edit', turn: 1, text: 'Fix the lexer' }]]);
    expect(composer.getSnapshot().text).toBe('my unsent note');
    await act(async () => root.unmount());
  });
});
