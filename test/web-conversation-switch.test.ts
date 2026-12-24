import { act, createElement } from 'react';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Stopped } from '../web/src/store';
import { FakeEvent, installFakeWindow } from './fake-dom';

/*
 * What is written in one conversation's box, when switching. Switching from one open conversation to another (a row
 * under Recent) renders the same <Conversation> with a new sessionId, as web/src/main.tsx does; Conversation keys its
 * view by sessionId, so nothing typed in one carries into the next.
 */
const win = installFakeWindow();
vi.stubGlobal('CSS', { supports: () => false, escape: (s: string) => s });
vi.stubGlobal(
  'ResizeObserver',
  class {
    observe() {}
    disconnect() {}
  },
);
vi.stubGlobal(
  'MutationObserver',
  class {
    observe() {}
    disconnect() {}
    takeRecords() {
      return [];
    }
  },
);
vi.mock('@astryxdesign/core/Chat', async (original) => ({
  ...(await original<object>()),
  ChatLayout: (p: { composer: unknown; children: unknown }) =>
    createElement('div', null, p.children as never, p.composer as never),
  useChatLayoutContext: () => null,
}));

vi.mock('../web/src/views/Bird', () => ({ ChatCorner: () => null }));
vi.mock('../web/src/views/Brand', () => ({ EmptyConversation: () => null }));
let createRoot: typeof import('react-dom/client').createRoot;
let Conversation: typeof import('../web/src/views/Conversation').Conversation;
let emptyConversation: typeof import('../web/src/store').emptyConversation;
beforeAll(async () => {
  ({ createRoot } = await import('react-dom/client'));
  ({ Conversation } = await import('../web/src/views/Conversation'));
  ({ emptyConversation } = await import('../web/src/store'));
});
afterAll(() => vi.unstubAllGlobals());

describe("a conversation's mode", () => {
  it('is on its element for the accents to read, follows the live status, and is left out when unknown', async () => {
    const state = emptyConversation();
    let changed = () => {};
    const connection = {
      onEvent: () => () => {},
      onState: () => () => {},
      offers: () => false,
      capabilities: [],
      request: async () => ({}),
    } as never;
    let shown = state;
    const conversations = {
      subscribe: (fn: () => void) => {
        changed = fn;
        return () => {};
      },
      get: () => shown,
      resets: () => 0,
    } as never;
    const container = win.document.createElement('div');
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    await act(async () => root.render(createElement(Conversation, { connection, conversations, sessionId: 'm' })));
    const modeAfter = async (mode: string) => {
      shown = { ...state, status: { ...state.status, mode: mode as never } };
      await act(async () => changed());
      return container.querySelector('.conversation')?.getAttribute('data-mode') ?? undefined;
    };
    expect(await modeAfter('chat')).toBe('chat');
    // `/code` typed in a chat: the status changes and every accent with it.
    expect(await modeAfter('code')).toBe('code');
    expect(await modeAfter('plan')).toBeUndefined();
    await act(async () => root.unmount());
  });
});

describe('after switching conversations', () => {
  it("the box does not send one conversation's unsent message to another", async () => {
    const sent: unknown[] = [];
    const connection = {
      onEvent: () => () => {},
      onState: (fn: (s: string) => void) => {
        fn('ready');
        return () => {};
      },
      offers: () => false,
      capabilities: [],
      request: async (method: string, params: unknown) => {
        if (method === 'turn.submit') sent.push(params);
        return {};
      },
    } as never;
    const states: Record<string, ReturnType<typeof emptyConversation>> = {
      a: emptyConversation(),
      b: emptyConversation(),
    };
    const conversations = { subscribe: () => () => {}, get: (id: string) => states[id], resets: () => 0 } as never;
    const container = win.document.createElement('div');
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    const show = (sessionId: string) =>
      act(async () => root.render(createElement(Conversation, { connection, conversations, sessionId })));
    await show('a');
    const box = () => {
      const found = container.querySelector('textarea');
      if (!found) throw new Error('no message box');
      return found;
    };
    // Typed in A, not sent.
    const { setDraft } = await import('../web/src/draft');
    await act(async () => setDraft('delete the build folder', 'a'));
    expect(box().value).toBe('delete the build folder');
    await show('b');
    expect(box().value).toBe('');
    await act(async () => root.unmount());
  });
});

describe('a conversation deleted on another device while it is on screen', () => {
  /** The page on conversation 'd': `show` draws it, stopped or not; a message sent there is out until `refuse`. */
  async function shown(state = emptyConversation({ title: 'Coveys' })) {
    const { setDraft } = await import('../web/src/draft');
    const { unsentStore, forgetUnsent } = await import('../web/src/unsent');
    forgetUnsent();
    let refuse: (e: Error) => void = () => {};
    const connection = {
      onEvent: () => () => {},
      onState: () => () => {},
      offers: () => false,
      capabilities: [],
      request: (method: string) =>
        method === 'turn.submit' ? new Promise((_, reject) => (refuse = reject)) : Promise.resolve({}),
    } as never;
    const conversations = { subscribe: () => () => {}, get: () => state, resets: () => 0 } as never;
    const gone: string[] = [];
    const container = win.document.createElement('div');
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    const show = (stopped?: Stopped) =>
      act(async () =>
        root.render(
          createElement(Conversation, {
            connection,
            conversations,
            sessionId: 'd',
            ...(stopped ? { stopped } : {}),
            onGo: (route) => void gone.push(route.page),
          }),
        ),
      );
    await show();
    const press = (label: string) =>
      act(async () => {
        const button = container.querySelectorAll('button').find((b) => b.textContent === label);
        if (!button) throw new Error(`no ${label} button`);
        button.dispatchEvent(new FakeEvent('click'));
      });
    return {
      container,
      unsentStore,
      gone,
      press,
      write: (text: string) => act(async () => setDraft(text, 'd')),
      /** Sends a message the engine has not answered yet. */
      send: (text: string) => act(async () => setDraft(text, 'd', { send: true })),
      refuse: () => act(async () => refuse(new Error('Open or attach to it first.'))),
      goes: () => show({ message: 'This conversation was deleted.', gone: true }),
      leave: () => act(async () => root.unmount()),
    };
  }
  const GOES_ALONG = 'What you had not sent goes with you to a new conversation.';

  it('has no box to write in, and what was written goes along to a new conversation', async () => {
    const p = await shown();
    await p.write('half a thought');
    expect(p.container.querySelector('textarea')?.value).toBe('half a thought');

    await p.goes();
    expect(p.container.textContent).toContain('This conversation was deleted.');
    expect(p.container.querySelector('textarea')).toBeNull();
    await expect(p.press('Try again')).rejects.toThrow('no Try again button');
    // It is said to be there, and stays until it is taken along.
    expect(p.container.textContent).toContain(GOES_ALONG);
    await p.press('Conversations');
    expect(p.unsentStore.get('d')?.text).toBe('half a thought');
    await p.press('New conversation');
    expect(p.gone).toEqual(['sessions', 'home']);
    expect(p.unsentStore.get()?.text).toBe('half a thought');
    expect(p.unsentStore.get('d')).toBeUndefined();
    await p.leave();
  });

  it('takes along a message that was on its way, and says so as it comes back', async () => {
    const p = await shown();
    await p.send('on its way');
    await p.goes();
    expect(p.container.textContent).not.toContain(GOES_ALONG);
    await p.refuse();
    expect(p.container.textContent).toContain(GOES_ALONG);
    await p.press('New conversation');
    expect(p.unsentStore.get()?.text).toBe('on its way');
    await p.leave();
  });

  it('takes it along too when the owner is quicker than the refusal', async () => {
    const p = await shown();
    await p.send('on its way');
    await p.goes();
    await p.press('New conversation');
    expect(p.unsentStore.get()).toBeUndefined();
    await p.refuse();
    expect(p.unsentStore.get()?.text).toBe('on its way');
    await p.leave();
  });

  it('takes along the messages still queued, the ones kept for the owner too', async () => {
    const queue = ['count the owls', 'and the quail'];
    const p = await shown({ ...emptyConversation({ title: 'Coveys' }), queue, queueForOwner: [0] });
    await p.write('half a thought');
    await p.goes();
    expect(p.container.textContent).toContain(GOES_ALONG);
    await p.press('New conversation');
    expect(p.unsentStore.get()?.text).toBe('count the owls\n\nand the quail\n\nhalf a thought');
    await p.leave();
  });
});
