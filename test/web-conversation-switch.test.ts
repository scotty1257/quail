import { act, createElement } from 'react';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { installFakeWindow } from './fake-dom';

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
