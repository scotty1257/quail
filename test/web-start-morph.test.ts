import { act, createElement } from 'react';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { sendWaitingFor, setDraft, takeDraft } from '../web/src/draft';
import { type MorphDocument, morphPage } from '../web/src/morph';
import { installFakeWindow } from './fake-dom';

/*
 * Starting a conversation from home: the page glides into it (a view transition, morph.ts) rather than cutting, and
 * the conversation does not flash its welcome card while the first message is on its way.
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
  ChatLayout: (p: { composer: unknown; children: unknown; emptyState: unknown }) =>
    createElement('div', null, (p.children || p.emptyState) as never, p.composer as never),
  useChatLayoutContext: () => null,
}));
vi.mock('../web/src/views/Bird', () => ({ ChatCorner: () => null }));
vi.mock('../web/src/views/Brand', () => ({
  EmptyConversation: () => createElement('p', { className: 'welcome' }, 'welcome'),
}));

let createRoot: typeof import('react-dom/client').createRoot;
let Conversation: typeof import('../web/src/views/Conversation').Conversation;
let emptyConversation: typeof import('../web/src/store').emptyConversation;
beforeAll(async () => {
  ({ createRoot } = await import('react-dom/client'));
  ({ Conversation } = await import('../web/src/views/Conversation'));
  ({ emptyConversation } = await import('../web/src/store'));
});
afterAll(() => vi.unstubAllGlobals());

/** A document whose view transitions run their update at once and finish when the test says. */
function morphDoc(o: { transitions?: boolean; reduce?: boolean } = {}) {
  const dataset: Record<string, string | undefined> = {};
  const seen: { during?: string } = {};
  let finish = () => {};
  const doc: MorphDocument = {
    documentElement: { dataset },
    defaultView: { matchMedia: () => ({ matches: o.reduce ?? false }) },
    ...(o.transitions === false
      ? {}
      : {
          startViewTransition: (update: () => void) => {
            seen.during = dataset.morph;
            update();
            return { finished: new Promise<void>((resolve) => (finish = resolve)) };
          },
        }),
  };
  return { doc, dataset, seen, finish: () => finish() };
}

describe('morphPage', () => {
  it('changes the page inside a view transition named on the root, and clears the name when it ends', async () => {
    const m = morphDoc();
    const update = vi.fn();
    morphPage('start', update, m.doc);
    expect(update).toHaveBeenCalledOnce();
    expect(m.seen.during).toBe('start');
    expect(m.dataset.morph).toBe('start');
    m.finish();
    await Promise.resolve();
    await Promise.resolve();
    expect(m.dataset.morph).toBeUndefined();
  });

  it('just changes the page where there are no view transitions', () => {
    const m = morphDoc({ transitions: false });
    const update = vi.fn();
    morphPage('start', update, m.doc);
    expect(update).toHaveBeenCalledOnce();
    expect(m.dataset.morph).toBeUndefined();
  });

  it('just changes the page under Reduce Motion', () => {
    const m = morphDoc({ reduce: true });
    const update = vi.fn();
    morphPage('start', update, m.doc);
    expect(update).toHaveBeenCalledOnce();
    expect(m.seen.during).toBeUndefined();
  });
});

describe('sendWaitingFor', () => {
  it('is true only for the conversation home left a message to send, and does not take it', () => {
    setDraft('hello', 'a', { send: true });
    expect(sendWaitingFor('a')).toBe(true);
    expect(sendWaitingFor('b')).toBe(false);
    expect(sendWaitingFor('a')).toBe(true);
    takeDraft('a');
    expect(sendWaitingFor('a')).toBe(false);
    setDraft('fill me', 'a');
    expect(sendWaitingFor('a')).toBe(false);
    takeDraft('a');
  });
});

describe('a conversation opened from home', () => {
  async function open(sessionId: string, submit: () => Promise<unknown>) {
    const connection = {
      onEvent: () => () => {},
      onState: (fn: (s: string) => void) => {
        fn('ready');
        return () => {};
      },
      offers: () => false,
      capabilities: [],
      request: async (method: string) => (method === 'turn.submit' ? submit() : {}),
    } as never;
    const state = { ...emptyConversation(), caughtUp: true };
    const conversations = { subscribe: () => () => {}, get: () => state, resets: () => 0 } as never;
    const container = win.document.createElement('div');
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    await act(async () => root.render(createElement(Conversation, { connection, conversations, sessionId })));
    return { welcome: () => container.querySelector('.welcome'), unmount: () => act(async () => root.unmount()) };
  }

  it('does not show its welcome while its first message is on the way', async () => {
    setDraft('what is in this folder?', 'quiet', { send: true });
    const page = await open('quiet', () => new Promise(() => {}));
    expect(page.welcome()).toBeNull();
    await page.unmount();
  });

  it('shows its welcome again when the first message fails to send', async () => {
    setDraft('what is in this folder?', 'failed', { send: true });
    const page = await open('failed', async () => {
      throw new Error('The engine is not answering.');
    });
    expect(page.welcome()).not.toBeNull();
    await page.unmount();
  });

  it('shows its welcome when nothing was handed over', async () => {
    const page = await open('plain', async () => ({}));
    expect(page.welcome()).not.toBeNull();
    await page.unmount();
  });
});
