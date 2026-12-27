import { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Connection, EventFrame } from '../web/src/connection';
import { REVISE_PENDING } from '../web/src/revise';
import { FakeEvent, type FakeNode, installFakeWindow } from './fake-dom';

/*
 * /fork on the real conversation page: pressed under an answer or typed in the box, it is the same command, and the
 * page goes to the copy when the engine says that it is open.
 */

const win = installFakeWindow();
vi.stubGlobal('CSS', { supports: () => false, escape: (s: string) => s });
class Observer {
  observe() {}
  unobserve() {}
  disconnect() {}
  takeRecords() {
    return [];
  }
}
vi.stubGlobal('ResizeObserver', Observer);
vi.stubGlobal('MutationObserver', Observer);
vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }));
vi.mock('@astryxdesign/core/Chat', async (original) => ({
  ...(await original<object>()),
  ChatLayout: (p: { composer: unknown; children: unknown }) =>
    createElement('div', null, p.children as never, p.composer as never),
  useChatLayoutContext: () => null,
}));
vi.mock('../web/src/views/Bird', () => ({ ChatCorner: () => null, Bird: () => null }));
vi.mock('../web/src/views/Brand', () => ({ EmptyConversation: () => null }));

let createRoot: typeof import('react-dom/client').createRoot;
let Conversation: typeof import('../web/src/views/Conversation').Conversation;
let Conversations: typeof import('../web/src/store').Conversations;
let mounted: { root: Root; node: FakeNode } | undefined;
beforeAll(async () => {
  ({ createRoot } = await import('react-dom/client'));
  ({ Conversation } = await import('../web/src/views/Conversation'));
  ({ Conversations } = await import('../web/src/store'));
});
afterEach(async () => {
  await act(async () => mounted?.root.unmount());
  mounted?.node.remove();
  mounted = undefined;
  win.document.activeElement = win.document.body;
});
afterAll(() => vi.unstubAllGlobals());

/** The page on a conversation of two finished turns, fed by hand. `answers` settle the commands it sent, in order. */
async function open() {
  const listeners = new Set<(f: EventFrame) => void>();
  const commands: Record<string, unknown>[] = [];
  const answers: { ran: () => void; refused: (why: string) => void }[] = [];
  const connection = {
    onSaved: () => () => {},
    onEvent: (fn: (f: EventFrame) => void) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    onState: () => () => {},
    follow: () => {},
    offers: () => false,
    capabilities: [],
    request: async (method: string, params: Record<string, unknown>) => {
      if (method === 'command.invoke') {
        commands.push(params);
        return new Promise((resolve, reject) =>
          answers.push({ ran: () => resolve({ ran: true }), refused: (why) => reject(new Error(why)) }),
        );
      }
      return method === 'session.open' ? { sessionId: 's', mode: 'chat', model: 'm', title: 'T' } : {};
    },
  } as unknown as Connection;
  const conversations = new Conversations(connection);
  await conversations.open({} as never);
  let seq = 0;
  const send = (body: object) =>
    act(async () => {
      const f = { kind: 'event', sessionId: 's', seq: ++seq, ...body } as unknown as EventFrame;
      for (const fn of listeners) fn(f);
    });
  const onGo = vi.fn();
  const node = win.document.createElement('div');
  win.document.body.appendChild(node);
  const root = createRoot(node as unknown as Element);
  mounted = { root, node };
  await act(async () => root.render(createElement(Conversation, { connection, conversations, sessionId: 's', onGo })));
  for (const [k, [asked, answer]] of [
    ['first', 'one'],
    ['second', 'two'],
  ].entries()) {
    const turnId = `t${k + 1}`;
    await send({ turnId, controller: { kind: 'turn.started', turnId, input: asked } });
    await send({ turnId, event: { type: 'text', text: answer } });
    await send({ turnId, event: { type: 'assistant', message: { role: 'assistant', content: answer } } });
    await send({ turnId, controller: { kind: 'turn.ended', turnId, status: 'completed', turn: k + 1 } });
  }
  const forks = () => node.findAll((n) => n.localName === 'button' && n.getAttribute('aria-label') === 'Fork');
  const box = node.querySelector('.composer-text') as FakeNode;
  return {
    node,
    onGo,
    commands,
    answers,
    forks,
    press: (button: FakeNode) => act(async () => void button.dispatchEvent(new FakeEvent('click'))),
    opened: (arg: string) =>
      send({ controller: { kind: 'client.effect', effect: 'open', surface: 'conversation', arg } }),
    /** Types a line and sends it: the trailing space closes the menu of commands. */
    run: async (line: string) => {
      await act(async () => {
        box.value = `${line} `;
        box.setSelectionRange(box.value.length, box.value.length);
        box.dispatchEvent(new FakeEvent('input'));
      });
      await act(async () => box.focus());
      await act(async () => void box.dispatchEvent(new FakeEvent('keydown', { key: 'Enter' })));
    },
  };
}

describe('forking a conversation on the page', () => {
  it('Fork under an answer runs /fork with its message’s number, and the page goes to the copy', async () => {
    const page = await open();
    expect(page.forks()).toHaveLength(2);
    await page.press(page.forks()[0]);
    expect(page.commands).toEqual([{ sessionId: 's', line: '/fork 1' }]);
    expect(page.onGo).not.toHaveBeenCalled();
    await page.opened('copy-1');
    expect(page.onGo).toHaveBeenCalledExactlyOnceWith({ page: 'conversation', id: 'copy-1' });
  });

  it('a second press makes no second copy while the first is being made', async () => {
    const page = await open();
    await page.press(page.forks()[1]);
    expect(page.commands).toEqual([{ sessionId: 's', line: '/fork 2' }]);
    for (const button of page.forks()) {
      expect(button.getAttribute('data-off-reason')).toBe(REVISE_PENDING);
      await page.press(button);
    }
    expect(page.commands).toHaveLength(1);
    await act(async () => page.answers[0].ran());
    expect(page.forks().map((b) => b.getAttribute('data-off-reason'))).toEqual([null, null]);
  });

  it('says why when the engine refuses, and stays', async () => {
    const page = await open();
    await page.press(page.forks()[0]);
    await act(async () => page.answers[0].refused('Quail is working on this conversation.'));
    expect(page.node.textContent).toContain('Quail is working on this conversation.');
    expect(page.onGo).not.toHaveBeenCalled();
  });

  it('/fork typed in the box does the same', async () => {
    const page = await open();
    await page.run('/fork');
    expect(page.commands).toMatchObject([{ sessionId: 's', line: '/fork' }]);
    await page.opened('copy-2');
    expect(page.onGo).toHaveBeenCalledExactlyOnceWith({ page: 'conversation', id: 'copy-2' });
  });
});
