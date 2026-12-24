import { act, createElement } from 'react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Connection, EventFrame } from '../web/src/connection';
import { keepSame, sameFields } from '../web/src/keep';
import type { Conversations } from '../web/src/store';
import { installFakeWindow } from './fake-dom';

/*
 * What a streamed word costs the page. A dozen exchanges with code blocks kept the main thread 100% busy at 60 tokens
 * a second, because every delta drew every row again, and the page finished the turn seconds after the engine (#323).
 */
const win = installFakeWindow();
vi.stubGlobal('CSS', { supports: () => false, escape: (s: string) => s });
class Observer {
  observe() {}
  disconnect() {}
  takeRecords() {
    return [];
  }
}
vi.stubGlobal('ResizeObserver', Observer);
vi.stubGlobal('MutationObserver', Observer);

/** The callbacks waiting for the next frame, as the page asked for them; `frame()` draws one, a while after the last. */
let waiting = new Map<number, () => void>();
let frameId = 0;
const frame = () => {
  vi.advanceTimersByTime(50);
  const due = [...waiting.values()];
  waiting = new Map();
  for (const fn of due) fn();
};

/** The rows under messages, by what they copy, as often as they were drawn. */
const drawn = vi.hoisted(() => [] as { copy: string; reasons: (string | undefined)[] }[]);
vi.mock('../web/src/views/MessageActions', async (original) => ({
  ...(await original<object>()),
  MessageActions: (p: { copy: string; actions?: { reason?: string }[] }) => {
    drawn.push({ copy: p.copy, reasons: (p.actions ?? []).map((a) => a.reason) });
    return null;
  },
}));
/** How often the composer's footer was drawn: it stands for everything around the transcript. */
const around = vi.hoisted(() => ({ draws: 0 }));
vi.mock('../web/src/views/StatusBar', () => ({
  StatusBar: () => {
    around.draws++;
    return null;
  },
}));
vi.mock('@astryxdesign/core/Chat', async (original) => ({
  ...(await original<object>()),
  ChatLayout: (p: { composer: unknown; children: unknown }) =>
    createElement('div', null, p.children as never, p.composer as never),
  useChatLayoutContext: () => null,
}));
// Astryx's own asks the document for selectors the fake one cannot match.
vi.mock('@astryxdesign/core/Collapsible', () => ({
  Collapsible: (p: { trigger: unknown; children: unknown }) =>
    createElement('div', null, p.trigger as never, p.children as never),
}));
vi.mock('../web/src/views/Bird', () => ({ ChatCorner: () => null }));
vi.mock('../web/src/views/Brand', () => ({ EmptyConversation: () => null }));

let createRoot: typeof import('react-dom/client').createRoot;
let Conversation: typeof import('../web/src/views/Conversation').Conversation;
let Store: typeof import('../web/src/store').Conversations;
beforeAll(async () => {
  ({ createRoot } = await import('react-dom/client'));
  ({ Conversation } = await import('../web/src/views/Conversation'));
  ({ Conversations: Store } = await import('../web/src/store'));
});
afterAll(() => vi.unstubAllGlobals());
beforeEach(() => {
  waiting = new Map();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  vi.stubGlobal('requestAnimationFrame', (fn: () => void) => {
    waiting.set(++frameId, fn);
    return frameId;
  });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => waiting.delete(id));
});
afterEach(() => vi.useRealTimers());

/** A store fed by hand, following one caught-up conversation `s`. */
async function follow(): Promise<{ store: Conversations; connection: Connection; send: (body: object) => void }> {
  const listeners = new Set<(f: EventFrame) => void>();
  const connection = {
    onEvent: (fn: (f: EventFrame) => void) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    onState: () => () => {},
    follow: () => {},
    offers: () => false,
    capabilities: [],
    request: async (method: string) =>
      method === 'session.open' ? { sessionId: 's', mode: 'code', model: 'm', title: 'T' } : {},
  } as unknown as Connection;
  const store = new Store(connection);
  await store.open({} as never);
  await Promise.resolve();
  let seq = 0;
  const send = (body: object) => {
    seq++;
    const f = { kind: 'event', sessionId: 's', seq, at: Date.now(), ...body } as unknown as EventFrame;
    for (const fn of listeners) fn(f);
  };
  return { store, connection, send };
}

const text = (words: string) => ({ event: { type: 'text', text: words } });
const started = (n: number) => ({ controller: { kind: 'turn.started', turnId: `t${n}`, input: `question ${n}` } });
const ended = (n: number) => ({ controller: { kind: 'turn.ended', turnId: `t${n}`, turn: n, outcome: 'done' } });
const answered = (words: string) => ({
  event: { type: 'assistant', message: { role: 'assistant', content: words } },
});

describe('deltas in one frame', () => {
  it('tell the page once, when the frame is drawn, and the state is whole meanwhile', async () => {
    const { store, send } = await follow();
    send(started(1));
    const told = vi.fn();
    store.subscribe(told);
    for (const word of ['one ', 'two ', 'three']) send(text(word));
    expect(told).not.toHaveBeenCalled();
    expect(store.get('s')?.transcript.blocks.at(-1)).toMatchObject({ text: 'one two three' });
    frame();
    expect(told).toHaveBeenCalledTimes(1);
    frame();
    expect(told).toHaveBeenCalledTimes(1);
  });

  it('come at most about thirty times a second on a screen that draws more often', async () => {
    const { store, send } = await follow();
    send(started(1));
    const told = vi.fn();
    store.subscribe(told);
    for (let i = 0; i < 120; i++) {
      if (i % 2 === 0) send(text('word '));
      vi.advanceTimersByTime(1000 / 120);
      const due = [...waiting.values()];
      waiting = new Map();
      for (const fn of due) fn();
    }
    expect(told.mock.calls.length).toBeGreaterThanOrEqual(15);
    expect(told.mock.calls.length).toBeLessThanOrEqual(31);
  });

  it('do not hold back anything else: the end of the turn is told at once, with the words before it', async () => {
    const { store, send } = await follow();
    send(started(1));
    const told = vi.fn();
    store.subscribe(told);
    send(text('one'));
    send(ended(1));
    expect(told).toHaveBeenCalledTimes(1);
    frame();
    expect(told).toHaveBeenCalledTimes(1);
  });

  it('still reach a window that draws no frames (hidden or covered), a few times a second', async () => {
    const { store, send } = await follow();
    send(started(1));
    const told = vi.fn();
    store.subscribe(told);
    for (let i = 0; i < 60; i++) {
      send(text('word '));
      vi.advanceTimersByTime(1000 / 60);
    }
    vi.advanceTimersByTime(1000);
    expect(told.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(told.mock.calls.length).toBeLessThanOrEqual(6);
  });
});

describe('a delta to the last answer', () => {
  it('draws no other row again, nor what is around the transcript, and the end of the turn draws them with their buttons on', async () => {
    const { store, connection, send } = await follow();
    for (const n of [1, 2, 3]) {
      send(started(n));
      send({ event: { type: 'tool_start', id: `c${n}`, name: 'read_file', label: 'a.ts', risk: 'read' } });
      send({
        event: {
          type: 'tool_end',
          id: `c${n}`,
          name: 'read_file',
          label: 'a.ts',
          ok: true,
          result: { output: 'x', summary: 'read' },
        },
      });
      send(answered(`answer ${n}`));
      send(ended(n));
    }
    const container = win.document.createElement('div');
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    await act(async () =>
      root.render(createElement(Conversation, { connection, conversations: store, sessionId: 's' })),
    );
    expect(drawn.map((d) => d.copy)).toEqual(expect.arrayContaining(['question 1', 'answer 1', 'answer 3']));
    await act(async () => {
      send(started(4));
      send(text('Once '));
      frame();
    });
    // The first words can move what is under the last answer; from here on only the streaming row changes.
    drawn.length = 0;
    around.draws = 0;
    for (const word of ['upon ', 'a ', 'time']) {
      await act(async () => {
        send(text(word));
        frame();
      });
    }
    expect(container.textContent).toContain('Once upon a time');
    expect(drawn).toEqual([]);
    expect(around.draws).toBe(0);
    await act(async () => {
      send(answered('Once upon a time'));
      send(ended(4));
    });
    const first = drawn.findLast((d) => d.copy === 'question 1');
    expect(first?.reasons).toEqual([undefined, undefined]);
    await act(async () => root.unmount());
  });
});

describe('a row already drawn', () => {
  async function shown() {
    const { store, connection, send } = await follow();
    send(started(1));
    send(answered('answer 1'));
    send(ended(1));
    const root = createRoot(win.document.createElement('div') as unknown as Element);
    await act(async () =>
      root.render(createElement(Conversation, { connection, conversations: store, sessionId: 's' })),
    );
    return { send, close: () => act(async () => root.unmount()) };
  }

  it('has its buttons turned off while a command such as /compact holds the conversation, and on again after', async () => {
    const page = await shown();
    const reasons = () => drawn.findLast((d) => d.copy === 'question 1')?.reasons;
    expect(reasons()).toEqual([undefined, undefined]);
    await act(async () =>
      page.send({
        controller: {
          kind: 'status.changed',
          mode: 'code',
          model: 'm',
          think: 'off',
          auto: false,
          planMode: false,
          busy: true,
        },
      }),
    );
    expect(reasons()).toEqual([expect.any(String), expect.any(String)]);
    await act(async () =>
      page.send({
        controller: {
          kind: 'status.changed',
          mode: 'code',
          model: 'm',
          think: 'off',
          auto: false,
          planMode: false,
          busy: false,
        },
      }),
    );
    expect(reasons()).toEqual([undefined, undefined]);
    await page.close();
  });

  it('is drawn again once midnight has passed, for its time to name its day', async () => {
    const page = await shown();
    const say = (words: string) =>
      act(async () => {
        page.send(text(words));
        frame();
      });
    await act(async () => {
      page.send(started(2));
      page.send(text('Once '));
      frame();
    });
    drawn.length = 0;
    await say('upon ');
    expect(drawn).toEqual([]);
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 86_400_000);
    try {
      await say('a time');
      expect(drawn.map((d) => d.copy)).toEqual(expect.arrayContaining(['question 1', 'answer 1']));
    } finally {
      now.mockRestore();
      await page.close();
    }
  });
});

describe('keepSame', () => {
  it('gives back the last value when nothing changed, and keeps the unchanged parts when something did', () => {
    const seen = new Set(['x']);
    const make = (words: string) => ({
      rows: [
        { id: 'a', steps: ['one'] },
        { id: 'b', words },
      ],
      seen,
    });
    const before = make('Once');
    expect(keepSame(before, make('Once'))).toBe(before);
    const after = keepSame(before, make('Once upon'));
    expect(after).toEqual(make('Once upon'));
    expect(after.rows[0]).toBe(before.rows[0]);
    expect(after.rows[1]).not.toBe(before.rows[1]);
  });

  it('takes a value with a part more, a part less or a different kind as changed', () => {
    expect(keepSame([1, 2], [1])).toEqual([1]);
    expect(keepSame([1], [1, 2])).toEqual([1, 2]);
    expect(keepSame({ a: 1, b: undefined }, { a: 1 })).toStrictEqual({ a: 1 });
    expect(keepSame({ b: undefined }, { a: undefined })).toStrictEqual({ a: undefined });
    expect(keepSame({ a: 1 }, [1])).toEqual([1]);
    const map = new Map([['a', 1]]);
    expect(keepSame(new Map([['a', 1]]), map)).toBe(map);
  });
});

describe('sameFields', () => {
  it('takes a field only one of them has as a difference, unless it holds nothing', () => {
    expect(sameFields({ a: 1 }, { a: 1 })).toBe(true);
    expect(sameFields({ a: 1 }, { a: 1, b: 2 })).toBe(false);
    expect(sameFields({ a: 1, b: 2 }, { a: 1 })).toBe(false);
    expect(sameFields({ a: undefined }, { b: 2 })).toBe(false);
    expect(sameFields({ a: undefined }, {})).toBe(true);
  });
});

describe('the state around the transcript', () => {
  it('stays the same while words stream, and moves on for a new block or the end of the turn', async () => {
    const { steadyState } = await import('../web/src/store');
    const { store, send } = await follow();
    send(started(1));
    send(text('Once '));
    const before = store.get('s');
    send(text('upon '));
    expect(store.get('s')).not.toBe(before);
    expect(steadyState(before, store.get('s'))).toBe(before);
    // The call the model writes next is named under the answer, so the page moves on for it, once.
    send({ event: { type: 'tool_draft', name: 'write_file', label: 'a.ts' } });
    expect(steadyState(before, store.get('s'))?.draft).toEqual({ name: 'write_file', label: 'a.ts' });
    send({ event: { type: 'tool_start', id: 'c', name: 'read_file', label: 'a.ts', risk: 'read' } });
    expect(steadyState(before, store.get('s'))).toBe(store.get('s'));
    const running = store.get('s');
    send(ended(1));
    expect(steadyState(running, store.get('s'))).toBe(store.get('s'));
  });

  // A new conversation has none of these fields, and gaining one counted as no change: the question of its first
  // /model was asked and never drawn (#407).
  it.each([
    ['prompt', { kind: 'prompt.requested', promptId: 'p', prompt: 'select', title: 'Model', items: [] }],
    ['viewer', { scene: null, meshId: 'm' }],
    ['mockups', { sets: [], open: null }],
    ['lastOutput', { name: 'read_file', label: 'a.ts', text: 'x' }],
    ['draft', { name: 'write_file', label: 'a.ts' }],
    ['ended', { turnId: 't1', outcome: 'done' }],
  ])('moves on when the conversation gains its first %s, and when it loses it', async (field, value) => {
    const { emptyConversation, steadyState } = await import('../web/src/store');
    const without = emptyConversation();
    const having = { ...without, [field]: value };
    expect(steadyState(without, having)).toBe(having);
    expect(steadyState(having, without)).toBe(without);
  });

  it('draws the first question a command asks in a conversation, without waiting for anything else', async () => {
    const { store, connection, send } = await follow();
    const container = win.document.createElement('div');
    const root = createRoot(container as unknown as Element);
    await act(async () =>
      root.render(createElement(Conversation, { connection, conversations: store, sessionId: 's' })),
    );
    await act(async () =>
      send({
        controller: {
          kind: 'prompt.requested',
          promptId: 'p',
          prompt: 'select',
          title: 'Pick a model',
          items: [{ value: 'a', label: 'Ornith' }],
        },
      }),
    );
    expect(container.textContent).toContain('Pick a model');
    await act(async () => root.unmount());
  });
});
