import { act, createElement } from 'react';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Block } from '../src/interaction/blocks';
import { type ComposerController, createComposer } from '../web/src/composing';
import { forgetUnsent, unsentStore } from '../web/src/unsent';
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
      caughtUp: true,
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
    composer.setContext({ sessionId: 's1', held: false, queue: [] });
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

  /** A page whose sends fail when told to and whose files are read when told to, with Edit pressed on demand. */
  async function page() {
    const refusals: ((e: Error) => void)[] = [];
    let read: (data: string) => void = () => {};
    let revised = 0;
    const connection = {
      request: (method: string) => {
        if (method === 'session.revise') {
          revised += 1;
          return Promise.resolve({});
        }
        if (method === 'queue.recall') return Promise.resolve({ text: 'queued words', images: [] });
        return new Promise((_, reject) => refusals.push(reject));
      },
    };
    const composer = createComposer({
      connection: connection as never,
      onError: () => {},
      unsent: unsentStore,
      readFile: () => new Promise((resolve) => (read = resolve)),
    });
    composer.setContext({ sessionId: 's1', held: false, queue: ['queued words'] });
    const disconnect = composer.connect({ focus: () => {} });
    let revisions: Revisions | undefined;
    const keep = (r: Revisions) => {
      revisions = r;
    };
    const root = createRoot(win.document.createElement('div') as unknown as Element);
    await act(async () => root.render(createElement(Probe, { connection, composer, keep })));
    const edit = () =>
      act(async () => {
        const button = revisions?.actionsFor(BLOCKS[0] as never).find((a) => a.id === 'edit');
        if (button && 'onAct' in button) button.onAct();
      });
    const cancel = () =>
      act(async () =>
        revisions?.onDockKeyDown({
          nativeEvent: { key: 'Escape', defaultPrevented: false },
          preventDefault: () => {},
        } as never),
      );
    const close = async () => {
      disconnect();
      composer.dispose();
      await act(async () => root.unmount());
      forgetUnsent();
    };
    const box = () => ({ text: composer.getSnapshot().text, images: composer.getSnapshot().images });
    return {
      composer,
      edit,
      cancel,
      close,
      box,
      refuse: () => {
        for (const refuse of refusals.splice(0)) refuse(new Error('offline'));
      },
      read: (d: string) => read(d),
      /** How many times the page has asked the engine to change a message. */
      revised: () => revised,
    };
  }
  const shot = () => new File(['x'], 'shot.png', { type: 'image/png' });

  it('gives back two sends that failed during the edit in the order they were typed', async () => {
    const p = await page();
    p.composer.type('one');
    const one = p.composer.submit();
    p.composer.type('two');
    const two = p.composer.submit();
    await p.edit();
    p.refuse();
    await Promise.all([one, two]);
    await p.cancel();
    expect(p.box().text).toBe('one\n\ntwo');
    await p.close();
  });

  it.each(['cancelled', 'sent'])('gives back a send that failed during the edit once the edit is %s', async (end) => {
    const p = await page();
    p.composer.fill({ text: 'first try', images: ['IMG'] });
    const sending = p.composer.submit();
    p.composer.type('typed since');
    await p.edit();
    p.refuse();
    await act(async () => sending);
    expect(p.box()).toEqual({ text: 'Fix the parser', images: [] });
    // Kept too, for an owner who leaves without ending the edit.
    expect(unsentStore.get('s1')?.text).toBe('first try\n\ntyped since');
    if (end === 'cancelled') await p.cancel();
    else await act(async () => p.composer.submit());
    expect(p.box()).toEqual({ text: 'first try\n\ntyped since', images: ['IMG'] });
    await p.close();
  });

  it('sets aside a queued message taken back and an image picked before the edit, not one picked during it', async () => {
    const p = await page();
    const before = p.composer.attach([shot()]);
    await p.edit();
    p.read('iVBORw0KGgoBEFORE');
    await act(async () => before);
    await act(async () => p.composer.takeQueued(0));
    expect(p.box()).toEqual({ text: 'Fix the parser', images: [] });
    const during = p.composer.attach([shot()]);
    p.read('iVBORw0KGgoDURING');
    await act(async () => during);
    expect(p.box().images).toEqual(['iVBORw0KGgoDURING']);
    await p.cancel();
    expect(p.box()).toEqual({ text: 'queued words', images: ['iVBORw0KGgoBEFORE', 'iVBORw0KGgoDURING'] });
    await p.close();
  });

  it('does not send the old message for an Enter that was waiting for a picture when Edit was pressed', async () => {
    const p = await page();
    const attaching = p.composer.attach([shot()]);
    p.composer.type('my new question');
    const sending = p.composer.submit();
    await p.edit();
    p.read('iVBORw0KGgoLATE');
    await act(async () => Promise.all([attaching, sending]));
    expect(p.revised()).toBe(0);
    expect(p.box()).toEqual({ text: 'Fix the parser', images: [] });
    await p.cancel();
    expect(p.box()).toEqual({ text: 'my new question', images: ['iVBORw0KGgoLATE'] });
    await p.close();
  });

  it('puts the words of an edit that was refused back in the edit', async () => {
    const p = await page();
    await p.edit();
    await act(async () => p.composer.type('/not a message'));
    await act(async () => p.composer.submit());
    expect(p.box().text).toBe('/not a message');
    await p.close();
  });
});
