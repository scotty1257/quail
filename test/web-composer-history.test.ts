import { act, createElement } from 'react';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ConversationState } from '../web/src/store';
import { FakeEvent, type FakeNode } from './fake-dom';
import { fakePage } from './mounted-page';

/*
 * Up and Down in the message box of a running conversation page: the words go in through the field's own editing, so
 * that Command+Z takes them out again, with the caret after them, and the line under the box says where that is.
 */

const page = fakePage();
vi.mock('@astryxdesign/core/Chat', async (original) => ({
  ...(await original<object>()),
  ChatLayout: (p: { composer: unknown; children: unknown }) =>
    createElement('div', null, p.children as never, p.composer as never),
  useChatLayoutContext: () => null,
}));
vi.mock('../web/src/views/Bird', () => ({ ChatCorner: () => null, Bird: () => null }));
vi.mock('../web/src/views/Brand', () => ({ EmptyConversation: () => null }));

let Conversation: typeof import('../web/src/views/Conversation').Conversation;
let emptyConversation: typeof import('../web/src/store').emptyConversation;
let forgetUnsent: typeof import('../web/src/unsent').forgetUnsent;
beforeAll(async () => {
  ({ Conversation } = await import('../web/src/views/Conversation'));
  ({ emptyConversation } = await import('../web/src/store'));
  ({ forgetUnsent } = await import('../web/src/unsent'));
});
afterEach(async () => {
  await page.close();
  forgetUnsent();
});
afterAll(() => vi.unstubAllGlobals());

type Box = FakeNode & {
  value: string;
  selectionStart: number;
  selectionEnd: number;
  scrollTop: number;
  scrollHeight: number;
};

const message = (n: number, text: string, more: object = {}) => ({
  id: `u${n}`,
  kind: 'user',
  turnId: `t${n}`,
  text,
  turn: n,
  ...more,
});
const answer = (n: number) => ({
  id: `a${n}`,
  kind: 'assistant',
  turnId: `t${n}`,
  text: `Answer ${n}.`,
  streaming: false,
  toolCalls: [],
});
const TWO = [message(1, 'first'), answer(1), message(2, 'second,\non two lines'), answer(2)];

/** How the engine answers a request, by its method; anything else gets an empty reply. */
type Answers = Record<string, () => unknown>;

/** The conversation page with these blocks and the keyboard in its message box. */
async function open(blocks: object[], more: Partial<ConversationState> = {}, answers: Answers = {}) {
  let state: ConversationState = { ...emptyConversation(), caughtUp: true, ...more };
  const listeners = new Set<() => void>();
  const calls: [string, Record<string, unknown>][] = [];
  const connection = {
    onEvent: () => () => {},
    onState: () => () => {},
    offers: () => false,
    capabilities: [],
    request: async (method: string, params: Record<string, unknown>) => {
      calls.push([method, params]);
      return answers[method]?.() ?? {};
    },
  };
  const conversations = {
    subscribe: (fn: () => void) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    get: () => state,
    resets: () => 0,
  };
  const become = (blocks: object[], more: Partial<ConversationState> = {}) =>
    act(async () => {
      state = { ...state, ...more, transcript: { ...state.transcript, blocks: blocks as never } };
      for (const fn of listeners) fn();
    });
  await become(blocks);
  await page.show(createElement(Conversation, { connection, conversations, sessionId: 's' } as never));
  const box = page.win.document.querySelector('.composer-text') as Box;
  const undone: string[] = [];
  const put = (value: string, caret = value.length) => {
    Object.assign(box, { value, selectionStart: caret, selectionEnd: caret });
    box.dispatchEvent(new FakeEvent('input'));
  };
  /** The browser's editing commands, each an edit that Command+Z takes back. */
  const execCommand = vi.fn((command: string, _ui?: boolean, arg = '') => {
    if (command === 'undo') {
      put(undone.pop() ?? box.value);
      return true;
    }
    const words = command === 'delete' ? '' : arg.replace(/&lt;/g, '<').replace(/&amp;/g, '&');
    undone.push(box.value);
    const before = box.value.slice(0, box.selectionStart);
    put(before + words + box.value.slice(box.selectionEnd), before.length + words.length);
    return true;
  });
  Object.assign(page.win.document, { execCommand });
  Object.assign(box, { scrollTop: 0, scrollHeight: 300 });
  await act(async () => box.focus());
  return {
    box,
    become,
    execCommand,
    sent: (method: string) => calls.filter(([m]) => m === method).map(([, params]) => params),
    calls,
    /** Presses a key in the box; whether the page took it for itself. */
    async key(key: string, held: object = {}) {
      const event = new FakeEvent('keydown', { key, timeStamp: await page.win.read() });
      Object.assign(event, held);
      await act(async () => {
        box.dispatchEvent(event);
        await new Promise((r) => setTimeout(r, 20));
      });
      return event.defaultPrevented;
    },
    type: (text: string) => act(async () => put(text)),
    /** Moves the caret, or selects; the page hears of it unless a key comes first. */
    caret: (start: number, end = start, o: { heard?: boolean } = {}) =>
      act(async () => {
        Object.assign(box, { selectionStart: start, selectionEnd: end });
        if (o.heard !== false) page.win.document.dispatchEvent(new FakeEvent('selectionchange'));
      }),
    undo: () => act(async () => void execCommand('undo')),
    /** The line under the box, and what a screen reader hears of it. */
    line: () => page.win.document.querySelector('.sent-place')?.childNodes.map((n) => n.textContent),
    said: () => {
      const line = page.win.document.querySelector('.status');
      return line
        ?.querySelectorAll('[role="status"]')
        .map((n) => n.textContent)
        .join('');
    },
  };
}

describe('Up and Down in the message box', () => {
  it('bring back the messages sent, the caret after them, and say where that is', async () => {
    const p = await open(TWO);
    expect([p.line(), p.said()]).toEqual([undefined, '']);
    expect(await p.key('ArrowUp')).toBe(true);
    expect(p.box.value).toBe('second,\non two lines');
    expect([p.box.selectionStart, p.box.selectionEnd]).toEqual([20, 20]);
    expect(p.box.scrollTop).toBe(300);
    expect([p.line(), p.said()]).toEqual([['1 of 2', '↑ older'], 'Message 1 of 2. Up for older.']);
    await p.key('ArrowUp');
    expect(p.box.value).toBe('first');
    expect(p.box.selectionStart).toBe(5);
    expect(p.line()).toEqual(['2 of 2', '↓ newer']);
    // At the oldest, Up stays where it is.
    expect(await p.key('ArrowUp')).toBe(true);
    expect(p.box.value).toBe('first');
    await p.key('ArrowDown');
    await p.key('ArrowDown');
    expect(p.box.value).toBe('');
    expect([p.line(), p.said()]).toEqual([undefined, '']);
    expect(p.calls.filter(([method]) => method !== 'command.list')).toEqual([]);
  });

  it('are the browser’s after an edit, with another key held, and in words of the owner’s own', async () => {
    const p = await open(TWO);
    for (const held of [{ shiftKey: true }, { altKey: true }, { metaKey: true }, { ctrlKey: true }])
      expect(await p.key('ArrowUp', held)).toBe(false);
    expect(p.box.value).toBe('');
    await p.key('ArrowUp');
    expect(await p.key('ArrowUp', { shiftKey: true })).toBe(false);
    await p.type('second,\non three lines');
    expect(p.line()).toBeUndefined();
    for (const k of ['ArrowUp', 'ArrowDown']) expect(await p.key(k)).toBe(false);
    expect(p.box.value).toBe('second,\non three lines');
  });

  it('are undone by Command+Z a message at a time, which leaves the box to the owner', async () => {
    const p = await open(TWO);
    await p.key('ArrowUp');
    await p.key('ArrowUp');
    await p.undo();
    expect(p.box.value).toBe('second,\non two lines');
    expect(p.line()).toBeUndefined();
    await p.undo();
    expect(p.box.value).toBe('');
    await p.key('ArrowUp');
    expect(p.line()).toEqual(['1 of 2', '↑ older']);
  });

  it('show the words, with the caret after them, where the browser refuses the edit', async () => {
    const p = await open(TWO);
    p.execCommand.mockImplementation(() => false);
    await p.key('ArrowUp');
    expect(p.box.value).toBe('second,\non two lines');
    expect(p.box.selectionStart).toBe(20);
    expect(p.line()).toEqual(['1 of 2', '↑ older']);
  });

  it('take a queued message back first while Quail works, and go through the history with none queued', async () => {
    const status = { ...emptyConversation().status, busy: true };
    const p = await open(TWO, { status, queue: ['waits'] });
    await p.key('ArrowUp');
    expect(p.sent('queue.recall')).toEqual([{ sessionId: 's' }]);
    expect([p.box.value, p.line()]).toEqual(['', undefined]);
    await p.become(TWO, { queue: [] });
    await p.key('ArrowUp');
    expect(p.sent('queue.recall')).toHaveLength(1);
    expect(p.box.value).toBe('second,\non two lines');
  });

  describe('right after Enter, before the page shows what was sent', () => {
    /** A reply the test gives when it says so. */
    const held = () => {
      let give = (_: unknown) => {};
      const reply = new Promise((resolve) => (give = resolve));
      return { reply, give: (value: unknown) => act(async () => give(value)) };
    };
    const working = () => ({ status: { ...emptyConversation().status, busy: true } });

    it.each([
      ['its reply has not come', false],
      ['the reply came and the queue does not show it yet', true],
    ])('take the message back while Quail works: %s', async (_, replied) => {
      const submit = held();
      const p = await open(TWO, working(), {
        'turn.submit': () => submit.reply,
        'queue.recall': () => ({ text: 'a tpyo' }),
      });
      await p.type('a tpyo');
      await p.key('Enter');
      if (replied) await submit.give({ queued: true });
      expect(await p.key('ArrowUp')).toBe(true);
      expect(p.sent('queue.recall')).toEqual([{ sessionId: 's' }]);
      expect([p.box.value, p.line()]).toEqual(['a tpyo', undefined]);
    });

    it('do nothing when Quail was idle, until the message shows, and then bring it back', async () => {
      const submit = held();
      const p = await open(TWO, {}, { 'turn.submit': () => submit.reply });
      await p.type('third');
      await p.key('Enter');
      expect(await p.key('ArrowUp')).toBe(false);
      await submit.give({ turnId: 't3' });
      expect(await p.key('ArrowUp')).toBe(false);
      expect(p.box.value).toBe('');
      await p.become([...TWO, message(3, 'third')], working());
      await p.key('ArrowUp');
      expect(p.box.value).toBe('third');
      expect(p.sent('queue.recall')).toEqual([]);
    });
  });

  it('wait until the whole conversation is there: half of one has another last message', async () => {
    const p = await open(TWO.slice(0, 2), { caughtUp: false });
    expect(await p.key('ArrowUp')).toBe(false);
    expect(p.box.value).toBe('');
    await p.become(TWO, { caughtUp: true });
    await p.key('ArrowUp');
    expect(p.line()).toEqual(['1 of 2', '↑ older']);
  });

  it('are the browser’s once the caret has moved, also back at the end, until the box is empty again', async () => {
    const p = await open(TWO);
    await p.key('ArrowUp');
    await p.caret(20);
    expect(p.line()).toEqual(['1 of 2', '↑ older']);
    await p.caret(3);
    expect([p.line(), p.said()]).toEqual([undefined, '']);
    for (const k of ['ArrowUp', 'ArrowDown']) expect(await p.key(k)).toBe(false);
    await p.caret(20);
    for (const k of ['ArrowUp', 'ArrowDown']) expect(await p.key(k)).toBe(false);
    expect(p.box.value).toBe('second,\non two lines');
    await p.type('');
    await p.key('ArrowUp');
    expect(p.line()).toEqual(['1 of 2', '↑ older']);
  });

  it('go by the caret as the key is pressed, before the page has heard that it moved', async () => {
    const p = await open(TWO);
    await p.key('ArrowUp');
    await p.caret(0, 20, { heard: false });
    expect(await p.key('ArrowUp')).toBe(false);
    expect(p.box.value).toBe('second,\non two lines');
  });

  it('keep their place as a message arrives, and send what is filled in as a message', async () => {
    const p = await open([message(1, '/usr/bin/env is missing'), message(2, 'second')]);
    await p.key('ArrowUp');
    await p.become([message(1, '/usr/bin/env is missing'), message(2, 'second'), message(3, 'from the phone')]);
    expect(p.line()).toEqual(['1 of 2', '↑ older']);
    await p.key('ArrowUp');
    expect(p.box.value).toBe('/usr/bin/env is missing');
    await p.key('Enter');
    expect(p.sent('turn.submit')).toEqual([{ sessionId: 's', text: '/usr/bin/env is missing', queue: true }]);
    expect(p.sent('command.invoke')).toEqual([]);
    expect([p.box.value, p.line()]).toEqual(['', undefined]);
  });

  it('stop as a message is opened to be edited, whose words the arrows then move in', async () => {
    const p = await open([message(1, 'first'), answer(1), message(2, 'second'), answer(2)]);
    await p.key('ArrowUp');
    await page.press('Edit message', 1);
    expect(p.box.value).toBe('second');
    expect(p.line()).toBeUndefined();
    expect(await p.key('ArrowUp')).toBe(false);
    expect(p.box.value).toBe('second');
  });

  it('forget the messages of a conversation that was cleared', async () => {
    const p = await open(TWO);
    await p.key('ArrowUp');
    await p.become([], { caughtUp: false });
    expect(p.line()).toEqual(['1 of 2', '↑ older']);
    await p.become([], { caughtUp: true });
    expect(p.line()).toBeUndefined();
    expect(p.box.value).toBe('second,\non two lines');
    expect(await p.key('ArrowUp')).toBe(false);
  });
});
