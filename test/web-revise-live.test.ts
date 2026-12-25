import { act, createElement } from 'react';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Block } from '../src/interaction/blocks';
import { type ComposerController, createComposer } from '../web/src/composing';
import { draftsIn, forgetUnsent, keptEdits, moveDeleted, unsentStore } from '../web/src/unsent';
import { installFakeWindow } from './fake-dom';

/*
 * Edit through a real composer in a running page: React's client renderer on a fake document, so the hook's
 * subscription to the composer runs as it does in the browser. Edit fills the box, Enter sends in its place, and the
 * box gets back what it held before.
 */

const win = installFakeWindow();
let createRoot: typeof import('react-dom/client').createRoot;
let useRevisions: typeof import('../web/src/views/Revise').useRevisions;
let KeptEdits: typeof import('../web/src/views/Revise').KeptEdits;
beforeAll(async () => {
  ({ createRoot } = await import('react-dom/client'));
  ({ useRevisions, KeptEdits } = await import('../web/src/views/Revise'));
});
afterAll(() => vi.unstubAllGlobals());

const BLOCKS: Block[] = [{ id: 'u1', kind: 'user', turnId: 't1', text: 'Fix the parser', turn: 1 }];

type Revisions = ReturnType<typeof useRevisions>;

/** Runs the hook on the page and hands what it returned to `keep` on every draw. */
function Probe(p: {
  connection: unknown;
  composer: ComposerController;
  keep: (r: Revisions) => void;
  blocks?: Block[];
}) {
  p.keep(
    useRevisions({
      connection: p.connection as never,
      sessionId: 's1',
      blocks: p.blocks ?? BLOCKS,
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

  /**
   * A page whose sends fail when told to and whose files are read when told to, with Edit pressed on demand. With
   * `holdsEdits` the engine answers an edit only when `answer` is called, with its refusal if there is one.
   */
  async function page({ holdsEdits = false, blocks = BLOCKS } = {}) {
    const refusals: ((e: Error) => void)[] = [];
    const errors: string[] = [];
    const requests: [string, Record<string, unknown>][] = [];
    let read: (data: string) => void = () => {};
    let answer: (refusal?: string) => void = () => {};
    const connection = {
      request: (method: string, params: Record<string, unknown>) => {
        requests.push([method, params]);
        if (method === 'session.revise') {
          if (!holdsEdits) return Promise.resolve({});
          return new Promise((resolve, reject) => {
            answer = (refusal) => (refusal === undefined ? resolve({}) : reject(new Error(refusal)));
          });
        }
        if (method === 'queue.recall') return Promise.resolve({ text: 'queued words', images: [] });
        return new Promise((_, reject) => refusals.push(reject));
      },
    };
    const composer = createComposer({
      connection: connection as never,
      onError: (message) => errors.push(message),
      unsent: unsentStore,
      readFile: () => new Promise((resolve) => (read = resolve)),
    });
    composer.setContext({ sessionId: 's1', held: false, queue: ['queued words'] });
    let focused = 0;
    const disconnect = composer.connect({ focus: () => void (focused += 1) });
    let revisions: Revisions | undefined;
    const keep = (r: Revisions) => {
      revisions = r;
    };
    const root = createRoot(win.document.createElement('div') as unknown as Element);
    const show = (now: Block[]) =>
      act(async () => {
        blocks = now;
        root.render(createElement(Probe, { connection, composer, keep, blocks }));
      });
    await show(blocks);
    const edit = () =>
      act(async () => {
        const button = revisions?.actionsFor(blocks[0] as never).find((a) => a.id === 'edit');
        if (button && 'onAct' in button) button.onAct();
      });
    const cancel = () =>
      act(async () =>
        revisions?.onDockKeyDown({
          nativeEvent: { key: 'Escape', defaultPrevented: false },
          preventDefault: () => {},
        } as never),
      );
    const leave = async () => {
      disconnect();
      composer.dispose();
      await act(async () => root.unmount());
    };
    const close = async () => {
      await leave();
      forgetUnsent();
    };
    const keptLine = () => {
      const bar = revisions?.bar as { type: unknown; props: Parameters<typeof KeptEdits>[0] } | undefined;
      return bar?.type === KeptEdits ? bar.props : undefined;
    };
    const box = () => ({ text: composer.getSnapshot().text, images: composer.getSnapshot().images });
    return {
      composer,
      edit,
      cancel,
      leave,
      close,
      box,
      errors,
      /** The transcript is drawn again, as after a change from another device. */
      show,
      /** The changed words that wait above the box, each with whether Edit can go on with them. */
      kept: () => keptLine()?.edits.map(({ edit, there }) => [edit.text, there]) ?? [],
      use: () => act(async () => keptLine()?.onUse(keptLine()?.edits[0].edit as never)),
      discard: () => act(async () => keptLine()?.onDiscard(keptLine()?.edits[0].edit as never)),
      /** How many times the box has asked for the focus. */
      focused: () => focused,
      answer: (refusal?: string) => act(async () => answer(refusal)),
      /** What the page asked the engine for with `method`. */
      asked: (method: string) => requests.filter(([m]) => m === method).map(([, params]) => params),
      refuse: () => {
        for (const refuse of refusals.splice(0)) refuse(new Error('offline'));
      },
      read: (d: string) => read(d),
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
    expect(p.asked('session.revise')).toEqual([]);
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

  describe('while the edit is on its way', () => {
    /** A page with `draft` in its box, whose message 1 is on its way to the engine as "Fix the lexer". */
    async function onItsWay(draft = { text: '', images: [] as string[] }) {
      const p = await page({ holdsEdits: true });
      p.composer.fill(draft);
      await p.edit();
      await act(async () => p.composer.type('Fix the lexer'));
      await act(async () => void p.composer.submit());
      expect(p.asked('session.revise')).toEqual([{ sessionId: 's1', action: 'edit', turn: 1, text: 'Fix the lexer' }]);
      return p;
    }
    /** Types `words` after what the box holds. */
    const typeOn = (p: Awaited<ReturnType<typeof page>>, words: string) =>
      act(async () => p.composer.type(p.box().text + words));

    afterEach(() => vi.useRealTimers());

    it('keeps what is typed in the box when the edit goes through', async () => {
      const p = await onItsWay();
      await typeOn(p, 'and how big?');
      await p.answer();
      expect(p.box().text).toBe('and how big?');
      expect(p.asked('session.revise')).toHaveLength(1);
      await p.close();
    });

    it('gives back the draft the edit had set aside, and what is typed follows it', async () => {
      const p = await onItsWay({ text: 'my note', images: ['MINE'] });
      await typeOn(p, ', and more');
      const picking = p.composer.attach([shot()]);
      p.read('iVBORw0KGgoDURING');
      await act(async () => picking);
      await act(async () => p.composer.takeQueued(0));
      const all = { text: 'my note, and more\n\nqueued words', images: ['MINE', 'iVBORw0KGgoDURING'] };
      expect(p.box()).toEqual(all);
      await p.answer();
      expect(p.box()).toEqual(all);
      await p.close();
    });

    it('sends what is typed as a message of its own, which waits its turn', async () => {
      const p = await onItsWay();
      await typeOn(p, 'and how big?');
      await act(async () => void p.composer.submit());
      expect(p.asked('turn.submit')).toEqual([{ sessionId: 's1', text: 'and how big?', queue: true }]);
      expect(p.asked('session.revise')).toHaveLength(1);
      expect(p.errors).toEqual([]);
      await p.close();
    });

    it('does not send the draft it gives back for a second press of the Enter that sent the edit', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      const p = await onItsWay({ text: 'my note', images: [] });
      await act(async () => void p.composer.submit());
      expect(p.asked('turn.submit')).toEqual([]);
      expect(p.box().text).toBe('my note');
      vi.advanceTimersByTime(1000);
      await act(async () => void p.composer.submit());
      expect(p.asked('turn.submit')).toHaveLength(1);
      await p.close();
    });

    it('keeps the draft for an owner who leaves before the answer, with what they typed', async () => {
      const p = await onItsWay({ text: 'my note', images: ['MINE'] });
      await typeOn(p, ', and more');
      await p.leave();
      await p.answer('Stopped.');
      const back = await page();
      expect(back.box()).toEqual({ text: 'my note, and more', images: ['MINE'] });
      expect(back.errors).toEqual(['Stopped.']);
      await back.close();
    });

    it('opens the edit again when it is refused, and the draft comes back after it', async () => {
      const p = await onItsWay({ text: 'my note', images: ['MINE'] });
      const focused = p.focused();
      await p.answer('Stopped.');
      expect(p.box()).toEqual({ text: 'Fix the lexer', images: [] });
      expect(p.focused(), 'the owner may be writing somewhere else').toBe(focused);
      expect(p.errors).toEqual(['Stopped.']);
      await p.cancel();
      expect(p.box()).toEqual({ text: 'my note', images: ['MINE'] });
      await p.close();
    });

    it('leaves what was typed in the box when the edit is refused, and Edit brings the changed words back', async () => {
      const p = await onItsWay({ text: 'my note', images: [] });
      await typeOn(p, ', and more');
      await p.answer('Stopped.');
      expect(p.box().text).toBe('my note, and more');
      expect(p.errors).toEqual(['Stopped.']);
      expect(p.kept()).toEqual([['Fix the lexer', true]]);
      await p.edit();
      expect(p.box().text).toBe('Fix the lexer');
      await act(async () => void p.composer.submit());
      expect(p.asked('session.revise').map((r) => r.text)).toEqual(['Fix the lexer', 'Fix the lexer']);
      expect(p.box().text).toBe('my note, and more');
      await p.answer();
      expect(p.box().text).toBe('my note, and more');
      // Sent now: the next edit starts from the message.
      await p.edit();
      expect(p.box().text).toBe('Fix the parser');
      await p.close();
    });
  });

  describe('the words of an edit that was not sent', () => {
    const user = (text: string, turn = 1): Block => ({ id: `n${turn}-${text}`, kind: 'user', turnId: 'x', text, turn });
    const CHANGED = [user('Fix the printer')];
    const type = (p: Awaited<ReturnType<typeof page>>, words: string) => act(async () => p.composer.type(words));
    /** A page with "my note" in its box and the words "Fix the lexer" kept, from an edit that was refused. */
    async function refused() {
      const p = await page({ holdsEdits: true });
      await p.edit();
      await type(p, 'Fix the lexer');
      await act(async () => void p.composer.submit());
      await type(p, 'my note');
      await p.answer('Stopped.');
      return p;
    }

    it('are there when the owner comes back to the conversation, and Edit opens them', async () => {
      await (await refused()).leave();
      const back = await page();
      expect(back.kept()).toEqual([['Fix the lexer', true]]);
      await back.edit();
      expect(back.box().text).toBe('Fix the lexer');
      expect(back.kept()).toEqual([]);
      await back.cancel();
      expect(back.box().text).toBe('my note');
      expect(back.kept()).toEqual([]);
      await back.close();
    });

    it('are kept when the refusal comes after the owner has left', async () => {
      const p = await page({ holdsEdits: true });
      await p.edit();
      await type(p, 'Fix the lexer');
      await act(async () => void p.composer.submit());
      await p.leave();
      await p.answer('Stopped.');
      const back = await page();
      expect(back.kept()).toEqual([['Fix the lexer', true]]);
      await back.use();
      expect(back.box().text).toBe('Fix the lexer');
      await back.close();
    });

    it('are kept when the owner leaves an open edit, unless they changed nothing', async () => {
      const p = await page();
      await p.edit();
      await p.leave();
      const again = await page();
      expect(again.kept()).toEqual([]);
      await again.edit();
      await type(again, 'Fix the lexer');
      await again.leave();
      const back = await page();
      expect(back.kept()).toEqual([['Fix the lexer', true]]);
      expect(back.box().text).toBe('');
      await back.close();
    });

    it.each([
      ['has other words now', CHANGED],
      ['is gone', [] as Block[]],
      ['is gone, and another has its number', [user('Something else')]],
      ['has another number, and its words are another’s', [user('Something else'), user('Fix the parser', 2)]],
    ])(
      'are not put under a message that %s: they stay to be read, and go in the box after what it holds',
      async (_what, blocks) => {
        const p = await refused();
        await p.show(blocks);
        expect(p.kept()).toEqual([['Fix the lexer', false]]);
        if (blocks.length) {
          await p.edit();
          expect(p.box().text).toBe((blocks[0] as { text: string }).text);
          await p.cancel();
          expect(p.kept()).toEqual([['Fix the lexer', false]]);
        }
        await p.use();
        expect(p.box().text).toBe('my note\n\nFix the lexer');
        expect(p.kept()).toEqual([]);
        expect(p.asked('session.revise')).toHaveLength(1);
        await p.close();
      },
    );

    it('stay when the box can’t take them, and go when the owner discards them', async () => {
      const p = await refused();
      await p.show([]);
      p.composer.setContext({ sessionId: 's1', held: true, queue: [] });
      await p.use();
      expect(p.kept()).toHaveLength(1);
      await p.discard();
      expect(p.kept()).toEqual([]);
      expect(p.box().text).toBe('my note');
      await p.close();
    });

    it('stay when another edit is refused too', async () => {
      const p = await refused();
      await p.show([user('Another')]);
      await p.edit();
      await type(p, 'Another one');
      await act(async () => void p.composer.submit());
      await type(p, 'my note, and more');
      await p.answer('Stopped.');
      expect(p.kept()).toEqual([
        ['Fix the lexer', false],
        ['Another one', true],
      ]);
      await p.close();
    });

    it('hand the keyboard to the message box when their Discard button goes', async () => {
      const p = await refused();
      const [button, area] = [win.document.createElement('button'), win.document.createElement('textarea')];
      area.className = 'composer-text';
      win.document.body.append(button, area);
      button.focus();
      await p.discard();
      expect(win.document.activeElement).toBe(area);
      button.remove();
      area.remove();
      await p.close();
    });

    it('are the ones whose button was pressed, when two are kept for one message', async () => {
      const p = await refused();
      await p.show([user('Another', 2)]);
      await p.edit();
      await type(p, 'Fix the scanner');
      await p.show(BLOCKS);
      await p.edit();
      await p.leave();
      const back = await page();
      expect(back.kept()).toEqual([
        ['Fix the lexer', true],
        ['Fix the scanner', true],
      ]);
      await back.use();
      expect(back.box().text).toBe('Fix the lexer');
      expect(keptEdits('s1').map((e) => e.text)).toEqual(['Fix the scanner']);
      await back.close();
    });

    it.each([
      ['once its turn has ended', user('Fix the lexer')],
      ['while Quail answers it', { ...user('Fix the lexer'), turn: undefined } as Block],
    ])('go when the edit was sent after all, %s', async (_when, message) => {
      const p = await refused();
      expect(p.kept()).toHaveLength(1);
      await p.show([message]);
      expect(p.kept()).toEqual([]);
      expect(keptEdits('s1')).toEqual([]);
      expect(p.box().text).toBe('my note');
      await p.close();
    });

    it('stay beside an older message with the same words that never got a number', async () => {
      const p = await refused();
      await p.show([{ ...user('Fix the lexer'), turn: undefined } as Block, ...BLOCKS]);
      expect(p.kept()).toEqual([['Fix the lexer', true]]);
      await p.close();
    });

    it('go to New with the draft when the conversation is deleted, and with nothing after a sign-out', async () => {
      await (await refused()).leave();
      expect(draftsIn(['s1'])).toBe(1);
      moveDeleted('s1', { queue: [] });
      expect(unsentStore.get()?.text).toBe('my note\n\nFix the lexer');
      expect(keptEdits('s1')).toEqual([]);
      forgetUnsent();
      await (await refused()).leave();
      forgetUnsent();
      expect(keptEdits('s1')).toEqual([]);
    });
  });
});
