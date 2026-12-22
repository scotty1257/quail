import { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Attachment } from '../web/src/attachment';
import { createComposer } from '../web/src/composing';
import type { Draft } from '../web/src/draft';
import { createErrorLine } from '../web/src/errorline';
import { leave } from '../web/src/foot';
import { forgetUnsent, unsentStore } from '../web/src/unsent';
import { FakeEvent, type FakeNode, installFakeWindow } from './fake-dom';

/*
 * The message box as a coding session uses it (#325): what is typed stays while the owner looks at another page, a
 * queued message a stopped turn left behind can still be sent, Escape stops a turn, and an old error goes away.
 */

const win = installFakeWindow();
vi.stubGlobal(
  'ResizeObserver',
  class {
    observe() {}
    disconnect() {}
  },
);

type Request = (method: string, params: Record<string, unknown>) => Promise<unknown>;

beforeEach(() => forgetUnsent());

/** A composer as the page makes one, writing to `sessionId` (none on home), with the page's own store. */
function composer(sessionId?: string, o: { request?: Request; draft?: Draft; onError?: (m: string) => void } = {}) {
  let draft = o.draft;
  const c = createComposer({
    connection: { request: o.request ?? (async () => ({})) } as never,
    onError: o.onError ?? (() => {}),
    unsent: unsentStore,
    drafts: {
      take: () => {
        const taken = draft;
        draft = undefined;
        return taken;
      },
      subscribe: () => () => {},
    },
  });
  c.setContext({ sessionId, busy: false, held: false, queue: ['first', 'second'] });
  const disconnect = c.connect({ focus: () => {} });
  return {
    c,
    text: () => c.getSnapshot().text,
    images: () => c.getSnapshot().images,
    leave: () => {
      disconnect();
      c.dispose();
    },
  };
}

describe('an unsent message', () => {
  it('is there again, with its images, when the owner comes back to the conversation', () => {
    const a = composer('a');
    a.c.fill({ text: 'half a thought', images: ['AAA'] });
    a.leave();
    const b = composer('b');
    expect(b.text()).toBe('');
    b.c.type('for b');
    b.leave();
    const again = composer('a');
    expect(again.text()).toBe('half a thought');
    expect(again.images()).toEqual(['AAA']);
  });

  it("is kept for home's box too", () => {
    const home = composer();
    home.c.type('a new idea');
    home.leave();
    expect(composer().text()).toBe('a new idea');
    expect(composer('a').text()).toBe('');
  });

  it('is dropped once it is sent, and once the owner clears it', async () => {
    const a = composer('a');
    a.c.type('send me');
    await a.c.submit();
    a.leave();
    expect(composer('a').text()).toBe('');
    const b = composer('b');
    b.c.type('never mind');
    b.c.type('');
    b.leave();
    expect(composer('b').text()).toBe('');
  });

  it('comes back when its send fails after the owner has left', async () => {
    let refuse: (e: Error) => void = () => {};
    const a = composer('a', { request: () => new Promise((_, reject) => (refuse = reject)) });
    a.c.type('lost on the way');
    const sending = a.c.submit();
    a.leave();
    refuse(new Error('offline'));
    await sending;
    expect(composer('a').text()).toBe('lost on the way');
  });

  it('is not the message being edited: what was written before the edit is what is kept', () => {
    const a = composer('a');
    a.c.type('my draft');
    a.c.divert(async () => {});
    a.c.fill({ text: 'an old message', images: [] }, { replace: true });
    a.leave();
    expect(composer('a').text()).toBe('my draft');
  });

  it('gives way to a suggested prompt', () => {
    const a = composer('a');
    a.c.type('my draft');
    a.leave();
    const draft = { text: 'explain this repo', images: [], send: false, suggested: true };
    expect(composer('a', { draft }).text()).toBe('explain this repo');
  });

  it('goes when the owner signs out', async () => {
    unsentStore.keep('a', { text: 'private', attached: [] as Attachment[] });
    await leave({ post: async () => new Response('{}'), close: () => {}, replace: () => {} });
    expect(unsentStore.get('a')).toBeUndefined();
  });
});

describe('a queued message that a stopped turn left waiting', () => {
  it('is sent by its place and words, and a refusal is said', async () => {
    const calls: unknown[] = [];
    const errors: string[] = [];
    const a = composer('a', {
      request: async (method, params) => {
        calls.push([method, params]);
        if (calls.length > 1) throw new Error('Quail is working.');
        return { turnId: 't1' };
      },
      onError: (m) => errors.push(m),
    });
    await a.c.sendQueued(1);
    expect(calls).toEqual([['queue.send', { sessionId: 'a', index: 1, text: 'second' }]]);
    await a.c.sendQueued(0);
    expect(errors).toEqual(['Quail is working.']);
  });
});

describe("a conversation's error line", () => {
  it('goes once something sent after it is taken, and not before', () => {
    const line = createErrorLine();
    line.say('Unknown command /status.');
    const taken = line.sending();
    expect(line.get()).toBe('Unknown command /status.');
    taken();
    expect(line.get()).toBeUndefined();
  });

  it('keeps an error said by the command itself, the same words included', () => {
    const line = createErrorLine();
    line.say('No such page.');
    const taken = line.sending();
    line.say('No such page.');
    taken();
    expect(line.get()).toBe('No such page.');
  });

  it('is told by the composer when a message or a command is taken, and not when it is refused', async () => {
    const taken = vi.fn();
    let refuse = false;
    const c = createComposer({
      connection: {
        request: async () => {
          if (refuse) throw new Error('no');
          return {};
        },
      } as never,
      onError: () => {},
      onSending: () => taken,
    });
    c.setContext({ sessionId: 'a', busy: false, held: false, queue: [] });
    c.type('hello');
    await c.submit();
    c.type('/help me');
    await c.submit();
    expect(taken).toHaveBeenCalledTimes(2);
    refuse = true;
    c.type('again');
    await c.submit();
    expect(taken).toHaveBeenCalledTimes(2);
  });
});

describe('the message box on the page', () => {
  let createRoot: typeof import('react-dom/client').createRoot;
  let Composer: typeof import('../web/src/views/Composer').Composer;
  const mounted: { root: Root; node: FakeNode }[] = [];
  beforeAll(async () => {
    ({ createRoot } = await import('react-dom/client'));
    ({ Composer } = await import('../web/src/views/Composer'));
  });
  afterEach(async () => {
    vi.useRealTimers();
    for (const { root, node } of mounted.splice(0)) {
      await act(async () => root.unmount());
      node.parentNode?.removeChild(node);
    }
  });
  afterAll(() => vi.unstubAllGlobals());

  async function mount(props: Record<string, unknown>) {
    const methods: string[] = [];
    const connection = {
      request: async (method: string) => {
        methods.push(method);
        return method === 'command.list' ? { commands: [{ name: '/help', aliases: [], help: 'help' }] } : {};
      },
    };
    const node = win.document.createElement('div');
    win.document.body.appendChild(node);
    const root = createRoot(node as unknown as Element);
    mounted.push({ root, node });
    const show = (more: Record<string, unknown> = {}) =>
      act(async () =>
        root.render(
          createElement(Composer, { connection, sessionId: 's1', onError: () => {}, ...props, ...more } as never),
        ),
      );
    await show();
    const pressEscape = async (target: FakeNode = win.document.body, before?: (e: FakeEvent) => void) => {
      const e = new FakeEvent('keydown', { key: 'Escape' });
      before?.(e);
      await act(async () => void target.dispatchEvent(e));
    };
    const stops = () => methods.filter((m) => m === 'turn.interrupt').length;
    return { node, show, pressEscape, stops, methods };
  }

  it('stops the running turn on Escape, from the box or anywhere on the page, and does nothing when idle', async () => {
    const p = await mount({ busy: true });
    await p.pressEscape();
    await p.pressEscape(p.node.querySelector('.composer-text') as FakeNode);
    expect(p.stops()).toBe(2);
    await p.show({ busy: false });
    await p.pressEscape();
    expect(p.stops()).toBe(2);
  });

  it.each([
    ['an approval waits', { approvalWaiting: true }],
    ['the page has a use for it (speech, an edit, a question)', { escapeTaken: true }],
  ])('leaves Escape alone while %s', async (_why, props) => {
    const p = await mount({ busy: true, ...props });
    await p.pressEscape();
    expect(p.stops()).toBe(0);
  });

  it('leaves Escape to whatever claimed it, and to another field', async () => {
    const p = await mount({ busy: true });
    await p.pressEscape(win.document.body, (e) => e.preventDefault());
    const field = win.document.createElement('input');
    win.document.body.appendChild(field);
    await p.pressEscape(field);
    win.document.body.removeChild(field);
    expect(p.stops()).toBe(0);
  });

  it('says a queued message was not sent once the turn is stopped, and offers to send it', async () => {
    vi.useFakeTimers();
    const p = await mount({ busy: true, queue: ['then the tests'] });
    const sends = () => p.node.querySelectorAll('button').filter((b) => b.textContent === 'Send');
    expect(p.node.querySelector('.queued-label')?.textContent).toBe('Queued, sends when Quail is done');
    expect(sends()).toHaveLength(0);
    // Between two turns the engine is idle for a moment: the label does not flash.
    await p.show({ busy: false });
    expect(p.node.querySelector('.queued-label')?.textContent).toBe('Queued, sends when Quail is done');
    await act(async () => vi.advanceTimersByTime(300));
    expect(p.node.querySelector('.queued-label')?.textContent).toBe('Not sent: Quail was stopped.');
    expect(sends()).toHaveLength(1);
    await act(async () => void sends()[0].dispatchEvent(new FakeEvent('click', {})));
    expect(p.methods).toContain('queue.send');
  });
});
