import { act, createElement } from 'react';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { diffOpen, setDiffOpen } from '../web/src/diffpane';
import { catchDroppedFiles } from '../web/src/filedrop';
import { effectFloor } from '../web/src/surface';
import { COPY_REFUSED } from '../web/src/views/MessageActions';
import { FakeEvent, installFakeWindow } from './fake-dom';

/*
 * Switching from one open conversation to another (a row under Recent) renders the same <Conversation> with a new
 * sessionId, as web/src/main.tsx does: no key.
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

describe('a tool row with a card', () => {
  it('has the output the conversation kept for it', async () => {
    const card = { kind: 'matches', files: [{ path: 'a.ts', hits: [{ line: 1, text: 'x' }] }], total: 1 };
    const grep = { id: 'g1', callId: 'g1', kind: 'tool', turnId: 't1', name: 'grep', label: 'needle', state: 'done' };
    const blocks = [
      { id: 'u', kind: 'user', turnId: 't1', text: 'Look' },
      { ...grep, card },
    ];
    const empty = emptyConversation();
    const state = {
      ...empty,
      caughtUp: true,
      status: { ...empty.status, mode: 'work' },
      transcript: { ...empty.transcript, blocks },
      cardOutputs: { g1: 'what grep printed' },
    };
    const connection = {
      onEvent: () => () => {},
      onState: () => () => {},
      offers: () => false,
      capabilities: [],
      request: async () => ({}),
    } as never;
    const conversations = { subscribe: () => () => {}, get: () => state, resets: () => 0 } as never;
    const container = win.document.createElement('div');
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    await act(async () => root.render(createElement(Conversation, { connection, conversations, sessionId: 's' })));
    const press = (words: string) =>
      act(async () => {
        const [button] = container.findAll((n) => n.localName === 'button' && n.textContent.includes(words));
        button.dispatchEvent(new FakeEvent('click'));
      });
    await press('needle');
    await press('Show output');
    expect(container.querySelector('.tool-card-output')?.textContent).toBe('what grep printed');
    await act(async () => root.unmount());
  });
});

describe('a todo on its card', () => {
  it('is ticked through the page’s own connection', async () => {
    const card = { kind: 'list', of: 'todos', items: [{ id: 7, text: 'Feed' }] };
    const blocks = [
      { id: 'u', kind: 'user', turnId: 't1', text: 'What is left?' },
      { id: 'l1', callId: 'l1', kind: 'tool', turnId: 't1', name: 'todos', label: 'list', state: 'done', card },
    ];
    const empty = emptyConversation();
    const state = { ...empty, caughtUp: true, transcript: { ...empty.transcript, blocks } };
    const request = vi.fn(async (method: string) =>
      method === 'todos.set' ? { todo: { id: 7, text: 'Feed', done: true }, at: 1 } : {},
    );
    const listen = () => () => {};
    const connection = { onEvent: listen, onState: listen, offers: () => false, capabilities: [], request } as never;
    const conversations = { subscribe: listen, get: () => state, resets: () => 0 } as never;
    const container = win.document.createElement('div');
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    await act(async () => root.render(createElement(Conversation, { connection, conversations, sessionId: 's' })));
    const box = () => container.querySelector('[role="checkbox"]');
    await act(async () => void box()?.dispatchEvent(new FakeEvent('click')));
    expect(request).toHaveBeenCalledWith('todos.set', { id: 7, done: true });
    expect(box()?.getAttribute('aria-checked')).toBe('true');
    await act(async () => root.unmount());
  });
});

describe('after switching conversations', () => {
  it('a command in the second one still has its effect on the page (/settings, /copy, /export)', async () => {
    const listeners = new Set<(f: unknown) => void>();
    const connection = {
      onEvent: (fn: (f: unknown) => void) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      onState: (fn: (s: string) => void) => {
        fn('ready');
        return () => {};
      },
      offers: () => false,
      capabilities: [],
      request: async () => ({}),
    } as never;
    // A long conversation (500 frames) and a short one (5 frames): every conversation numbers its frames from 1.
    const states: Record<string, ReturnType<typeof emptyConversation>> = {
      long: { ...emptyConversation(), lastSeq: 500 },
      short: { ...emptyConversation(), lastSeq: 5 },
    };
    const conversations = { subscribe: () => () => {}, get: (id: string) => states[id], resets: () => 0 } as never;
    const onGo = vi.fn();
    const container = win.document.createElement('div');
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    const show = (sessionId: string) =>
      act(async () => root.render(createElement(Conversation, { connection, conversations, sessionId, onGo })));
    await show('long');
    await show('short');
    // /settings typed in the short conversation: the engine answers with a client.effect.
    await act(async () => {
      for (const fn of listeners)
        fn({
          kind: 'event',
          sessionId: 'short',
          seq: 6,
          controller: { kind: 'client.effect', effect: 'open', surface: 'settings' },
        });
    });
    expect(onGo).toHaveBeenCalledWith({ page: 'settings' });
    // A frame the short conversation had already replayed (seq 5) does not run again.
    onGo.mockClear();
    await act(async () => {
      for (const fn of listeners)
        fn({
          kind: 'event',
          sessionId: 'short',
          seq: 5,
          controller: { kind: 'client.effect', effect: 'open', surface: 'settings' },
        });
    });
    expect(onGo).not.toHaveBeenCalled();
    // /connect in the app goes to where a key is set, not to the web's advice about the server's secrets.
    vi.stubGlobal('quailDesktop', {});
    await act(async () => {
      const controller = { kind: 'client.effect', effect: 'open', surface: 'connect' };
      for (const fn of listeners) fn({ kind: 'event', sessionId: 'short', seq: 7, controller });
    });
    vi.stubGlobal('quailDesktop', undefined);
    expect(onGo).toHaveBeenCalledWith({ page: 'settings', section: 'Keys' });
    // /diff opens the Changes pane of the conversation it was typed in.
    await act(async () => {
      const controller = { kind: 'client.effect', effect: 'open', surface: 'changes' };
      for (const fn of listeners) fn({ kind: 'event', sessionId: 'short', seq: 8, controller });
    });
    expect([diffOpen('short'), diffOpen('long')]).toEqual([true, false]);
    setDiffOpen('short', false);
    await act(async () => root.unmount());
  });
});

describe('a file dropped on a conversation in the app', () => {
  it('is named from the folder of that conversation', async () => {
    const droppedPaths = vi.fn(async () => []);
    vi.stubGlobal('quailDesktop', { droppedPaths, onCommand: () => () => {} });
    const empty = emptyConversation();
    const state = { ...empty, status: { ...empty.status, cwd: '/Users/me/work' } };
    const conversations = { subscribe: () => () => {}, get: () => state, resets: () => 0 } as never;
    const connection = {
      onEvent: () => () => {},
      onState: () => () => {},
      offers: () => false,
      capabilities: [],
      request: async () => ({}),
    } as never;
    const root = createRoot(win.document.createElement('div') as unknown as Element);
    await act(async () => root.render(createElement(Conversation, { connection, conversations, sessionId: 's' })));
    const document = { querySelector: () => null, documentElement: { toggleAttribute: () => {} } };
    const page = Object.assign(new EventTarget(), { document });
    catchDroppedFiles(page as unknown as Window, { app: true });
    const file = new File(['x'], 'notes.md', { type: 'text/markdown' });
    const items = [{ kind: 'file', type: file.type, getAsFile: () => file, webkitGetAsEntry: () => null }];
    const dataTransfer = { types: ['Files'], items, files: [file], getData: () => '' };
    await act(async () => void page.dispatchEvent(Object.assign(new Event('drop'), { dataTransfer })));
    expect(droppedPaths).toHaveBeenCalledWith([file], '/Users/me/work');
    await act(async () => root.unmount());
    vi.stubGlobal('quailDesktop', undefined);
  });
});

describe('/copy on the page', () => {
  /** The page with a clipboard of the test's own, told to copy "The answer." as /copy asks. */
  async function copying(clipboard: { writeText: (text: string) => Promise<void> } | undefined) {
    vi.stubGlobal('navigator', { ...globalThis.navigator, clipboard });
    const listeners = new Set<(f: unknown) => void>();
    const requests: [string, unknown][] = [];
    const connection = {
      onEvent: (fn: (f: unknown) => void) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      onState: (fn: (s: string) => void) => {
        fn('ready');
        return () => {};
      },
      offers: () => false,
      capabilities: [],
      request: async (method: string, params: unknown) => {
        requests.push([method, params]);
        return {};
      },
    } as never;
    const state = emptyConversation();
    const conversations = { subscribe: () => () => {}, get: () => state, resets: () => 0 } as never;
    const container = win.document.createElement('div');
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    await act(async () => root.render(createElement(Conversation, { connection, conversations, sessionId: 's1' })));
    const controller = { kind: 'client.effect', effect: 'copy', text: 'The answer.', copyId: 'c1' };
    await act(async () => {
      for (const fn of listeners) fn({ kind: 'event', sessionId: 's1', seq: 1, controller });
    });
    const page = { text: container.textContent, done: requests.filter(([method]) => method === 'copy.done') };
    await act(async () => root.unmount());
    return page;
  }

  it('tells quail once the browser took the text, which then says it copied', async () => {
    const taken: string[] = [];
    const page = await copying({ writeText: async (text) => void taken.push(text) });
    expect(taken).toEqual(['The answer.']);
    expect(page.done).toEqual([['copy.done', { sessionId: 's1', copyId: 'c1' }]]);
    expect(page.text).not.toContain('did not let the page copy');
  });

  it.each([
    ['refuses', { writeText: () => Promise.reject(new Error('Write permission denied.')) }],
    ['has no clipboard for the page', undefined],
  ])('says the copy was refused when the browser %s, and claims nothing', async (_, clipboard) => {
    const page = await copying(clipboard);
    expect(page.text).toContain(COPY_REFUSED);
    expect(page.done).toEqual([]);
  });
});

describe('effectFloor', () => {
  it('keeps the floor in the same conversation', () => {
    const seen = { sessionId: 'a', seq: 7 };
    expect(effectFloor(seen, 'a', 500)).toBe(seen);
  });

  it("starts again from the new conversation's replayed frames, so a replayed effect does not run twice", () => {
    expect(effectFloor({ sessionId: 'long', seq: 500 }, 'short', 5)).toEqual({ sessionId: 'short', seq: 5 });
  });
});
