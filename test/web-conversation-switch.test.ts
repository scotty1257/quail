import { act, createElement } from 'react';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Stopped } from '../web/src/store';
import { FakeEvent, type FakeNode, installFakeWindow } from './fake-dom';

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

/** The microphone: how many recordings are open, what the detector says of the newest, and the words it comes to. */
const mic = vi.hoisted(() => ({
  open: 0,
  speech: (_event: 'start' | 'end') => {},
  words: async (): Promise<string> => '',
}));
vi.mock('../web/src/voice/listen', () => ({
  listen: async (_request: unknown, on: { onSpeech?: typeof mic.speech }) => {
    mic.open += 1;
    mic.speech = on.onSpeech ?? (() => {});
    const close = () => void (mic.open -= 1);
    return {
      finish: () => {
        close();
        return mic.words();
      },
      cancel: close,
    };
  },
}));
const stopSpeaking = vi.hoisted(() => vi.fn());
vi.mock('../web/src/voice/speaker', async (original) => ({ ...(await original<object>()), stopSpeaking }));
vi.mock('../web/src/views/Bird', () => ({ Bird: () => null, ChatCorner: () => null }));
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
  async function shown(state = emptyConversation({ title: 'Coveys' }), { voice = false } = {}) {
    const { setDraft } = await import('../web/src/draft');
    const { unsentStore, forgetUnsent } = await import('../web/src/unsent');
    forgetUnsent();
    let refuse: (e: Error) => void = () => {};
    const asked: string[] = [];
    const connection = {
      onEvent: () => () => {},
      onState: () => () => {},
      offers: () => voice,
      capabilities: [],
      request: (method: string) => {
        asked.push(method);
        return ['turn.submit', 'session.revise'].includes(method)
          ? new Promise((_, reject) => (refuse = reject))
          : Promise.resolve({});
      },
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
    /** Presses the button a screen reader calls `name`. */
    const click = (name: string) =>
      act(async () => {
        const button = container.querySelectorAll('button').find((b) => b.getAttribute('aria-label') === name);
        if (!button) throw new Error(`no ${name} button`);
        button.dispatchEvent(new FakeEvent('click'));
      });
    return {
      container,
      asked,
      show,
      click,
      unsentStore,
      gone,
      press,
      write: (text: string) => act(async () => setDraft(text, 'd')),
      /** Sends a message the engine has not answered yet. */
      send: (text: string) => act(async () => setDraft(text, 'd', { send: true })),
      refuse: () => act(async () => refuse(new Error('This conversation is not open in quail now.'))),
      goes: () => show({ message: 'This conversation was deleted.', gone: true }),
      leave: () => act(async () => root.unmount()),
    };
  }
  const GOES_ALONG = 'What you had not sent is in the message box on New.';

  it('has no box to write in, and what was written goes along to a new conversation', async () => {
    const p = await shown();
    await p.write('half a thought');
    expect(p.container.querySelector('textarea')?.value).toBe('half a thought');

    await p.goes();
    expect(p.container.textContent).toContain('This conversation was deleted.');
    expect(p.container.querySelector('textarea')).toBeNull();
    await expect(p.press('Try again')).rejects.toThrow('no Try again button');
    // There at once, so it does not matter which way the owner leaves, and once, however often they come back.
    expect(p.container.textContent).toContain(GOES_ALONG);
    expect(p.unsentStore.get()?.text).toBe('half a thought');
    expect(p.unsentStore.get('d')).toBeUndefined();
    await p.press('Conversations');
    await p.press('New conversation');
    expect(p.gone).toEqual(['sessions', 'home']);
    await p.leave();
    expect(p.unsentStore.get()?.text).toBe('half a thought');
  });

  it.each(['before', 'after'])(
    'keeps what was written when it is deleted here, answered %s the page hears',
    async (when) => {
      const { deleteEach } = await import('../web/src/sessions');
      const p = await shown();
      await p.write('half a thought');
      const deleting = () => act(async () => void (await deleteEach((async () => ({ deleted: 1 })) as never, ['d'])));
      if (when === 'before') await deleting();
      await p.goes();
      if (when === 'after') await deleting();
      await p.leave();
      expect(p.unsentStore.get()?.text).toBe('half a thought');
    },
  );

  /** A conversation whose one message can be edited. */
  const answered = () => {
    const empty = emptyConversation({ title: 'Coveys' });
    const blocks = [
      { id: 'u1', kind: 'user', turnId: 't1', text: 'Fix the parser', turn: 1 },
      { id: 'a1', kind: 'assistant', turnId: 't1', text: 'Fixed.', streaming: false, toolCalls: [] },
    ] as never;
    return { ...empty, transcript: { ...empty.transcript, turnId: 't1', blocks } };
  };

  it('takes along a message being edited, and the draft set aside for it', async () => {
    const p = await shown(answered());
    await p.write('half a thought');
    await p.click('Edit message');
    expect(p.container.querySelector('textarea')?.value).toBe('Fix the parser');
    await p.write('Fix the lexer');
    expect(p.container.querySelector('textarea')?.value).toBe('Fix the lexer');
    await p.goes();
    await p.leave();
    expect(p.unsentStore.get()?.text).toBe('half a thought\n\nFix the lexer');
  });

  it('takes along an edit that was on its way', async () => {
    const p = await shown(answered());
    await p.click('Edit message');
    await p.click('Send');
    expect(p.asked).toContain('session.revise');
    await p.goes();
    expect(p.unsentStore.get()).toBeUndefined();
    await p.refuse();
    expect(p.unsentStore.get()?.text).toBe('Fix the parser');
    await p.leave();
  });

  it('turns the microphone off, and stops reading aloud, as no button is left to do it', async () => {
    const p = await shown(undefined, { voice: true });
    await p.click('Talk: speak and hear the answers');
    expect(mic.open).toBe(1);
    stopSpeaking.mockClear();
    await p.goes();
    expect(mic.open).toBe(0);
    expect(stopSpeaking).toHaveBeenCalled();
    await p.leave();
    expect(mic.open).toBe(0);
  });

  const TALK = 'Talk: speak and hear the answers';
  const NOT_SENT = 'A message was not sent, because its conversation is gone. It is in the message box on New.';

  /** What is said to New's box as it comes on the page. */
  async function saidOnNew() {
    const { unsentStore } = await import('../web/src/unsent');
    const said: string[] = [];
    unsentStore.live(undefined, { add: () => {}, error: (m) => said.push(m) })();
    return said;
  }

  /** Makes the engine write down what is said next, once the returned function gives it the words, or an error. */
  function writesDown() {
    let settle: (words: string | Error) => void = () => {};
    const words = new Promise<string>((resolve, reject) => {
      settle = (w) => (typeof w === 'string' ? resolve(w) : reject(w));
    });
    mic.words = () => words;
    return (w: string | Error) => act(async () => settle(w));
  }

  it('takes along what was said in Talk and was still being written down, and sends nothing', async () => {
    const p = await shown(undefined, { voice: true });
    const written = writesDown();
    await p.click(TALK);
    await act(async () => mic.speech('start'));
    await act(async () => mic.speech('end'));
    await p.goes();
    await written(' count the owls ');
    expect(p.unsentStore.get()?.text).toBe('count the owls');
    expect(p.container.textContent).toContain(GOES_ALONG);
    expect(p.asked).not.toContain('turn.submit');
    await p.leave();
    expect(await saidOnNew()).toEqual([NOT_SENT]);
  });

  it('takes along a sentence it cut off, and nothing when nobody was speaking', async () => {
    const p = await shown(undefined, { voice: true });
    const written = writesDown();
    await p.click(TALK);
    await act(async () => mic.speech('start'));
    await p.goes();
    expect(mic.open).toBe(0);
    await written('count the');
    expect(p.unsentStore.get()?.text).toBe('count the');
    await p.leave();

    const quiet = await shown(undefined, { voice: true });
    writesDown();
    mic.words = async () => 'Thank you.';
    await quiet.click(TALK);
    await quiet.goes();
    expect(mic.open).toBe(0);
    expect(quiet.unsentStore.get()).toBeUndefined();
    await quiet.leave();
  });

  it('takes along what was said in Talk and was on its way', async () => {
    const p = await shown(undefined, { voice: true });
    mic.words = async () => 'count the owls';
    await p.click(TALK);
    await act(async () => mic.speech('end'));
    expect(p.asked).toContain('turn.submit');
    await p.goes();
    await p.refuse();
    expect(p.unsentStore.get()?.text).toBe('count the owls');
    await p.leave();
    expect(await saidOnNew()).toEqual([NOT_SENT]);
  });

  it('says that what was said could not be written down', async () => {
    const p = await shown(undefined, { voice: true });
    const written = writesDown();
    await p.click(TALK);
    await act(async () => mic.speech('end'));
    await p.goes();
    await written(new Error('The speech model stopped.'));
    expect(p.container.textContent).toContain('What you said last was not written down: The speech model stopped.');
    await p.leave();
  });

  it('leaves what was said in Talk in the message box when the owner leaves before it is written down', async () => {
    const p = await shown(undefined, { voice: true });
    const written = writesDown();
    await p.click(TALK);
    await act(async () => mic.speech('end'));
    await p.leave();
    const said: string[] = [];
    const left = p.unsentStore.live(undefined, { add: () => {}, error: (m) => said.push(m) });
    await written(' count the owls ');
    left();
    expect(p.unsentStore.get('d')?.text).toBe('count the owls');
    expect(p.unsentStore.get()).toBeUndefined();
    expect(p.asked).not.toContain('turn.submit');
    expect(said).toEqual([
      'What you said in another conversation was not sent, because you left it. It is in that conversation’s message box.',
    ]);
  });

  it('says that what was said in Talk could not be written down once the owner had left', async () => {
    const p = await shown(undefined, { voice: true });
    const written = writesDown();
    await p.click(TALK);
    await act(async () => mic.speech('end'));
    await p.leave();
    await written(new Error('The speech model stopped.'));
    const said: string[] = [];
    p.unsentStore.live('d', { add: () => {}, error: (m) => said.push(m) })();
    expect(said).toEqual(['What you said last was not written down: The speech model stopped.']);
  });

  it('keeps nothing of Talk that the owner turned off while it was writing down', async () => {
    const p = await shown(undefined, { voice: true });
    const written = writesDown();
    await p.click(TALK);
    await act(async () => mic.speech('end'));
    await p.click('Turn Talk off');
    await p.leave();
    await written('count the owls');
    expect(p.unsentStore.get('d')).toBeUndefined();
  });

  it('says on New that dictated words could not be written down once their box had gone', async () => {
    const p = await shown(undefined, { voice: true });
    const written = writesDown();
    await p.click('Record a message');
    await p.goes();
    await p.leave();
    await written(new Error('The speech model stopped.'));
    expect(await saidOnNew()).toEqual(['What you said last was not written down: The speech model stopped.']);
  });

  it.each(['recorded', 'written down'])('takes along what was being %s for the message box', async (when) => {
    const p = await shown(undefined, { voice: true });
    const written = writesDown();
    await p.write('half a thought');
    await p.click('Record a message');
    expect(mic.open).toBe(1);
    if (when === 'written down') await p.click('Stop recording and write it down (Enter). Escape cancels.');
    await p.goes();
    expect(mic.open).toBe(0);
    await written('and the owls');
    expect(p.unsentStore.get()?.text).toBe('half a thought\n\nand the owls');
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

  it('says that the images of the messages still queued did not go along', async () => {
    const queue = ['count the owls', 'and the quail'];
    const p = await shown({ ...emptyConversation({ title: 'Coveys' }), queue, queueImages: [1, 2] });
    await p.goes();
    expect(p.container.textContent).toContain(
      `${GOES_ALONG} 3 images of messages that were waiting did not go along. Attach them again.`,
    );
    await p.leave();
  });

  it('can send a waiting message into a turn that runs, not while a command holds the conversation', async () => {
    const waits = { ...emptyConversation({ title: 'Coveys', busy: true }), queue: ['use tabs'] };
    const sendsNow = (p: { container: FakeNode }) =>
      p.container.querySelectorAll('button').filter((b) => b.textContent === 'Send now').length;
    const turn = await shown({ ...waits, running: 't1' });
    expect(sendsNow(turn)).toBe(1);
    await turn.leave();
    const command = await shown({ ...waits, holding: 'holding-3' });
    expect(command.container.textContent).toContain('use tabs');
    expect(sendsNow(command)).toBe(0);
    await command.leave();
    const goesIn = await shown({ ...waits, running: 't1', queueNext: 0 });
    expect(goesIn.container.textContent).toContain('Goes in after this step');
    expect(sendsNow(goesIn)).toBe(0);
    await goesIn.leave();
  });
});

describe('a conversation that can not be opened, its project removed say', () => {
  const REMOVED = 'This conversation works in the project app, which was removed.';

  it('keeps what is sent there in the box, asks the engine nothing and says what to do', async () => {
    const { setDraft } = await import('../web/src/draft');
    const { forgetUnsent, unsentStore } = await import('../web/src/unsent');
    forgetUnsent();
    const asked: string[] = [];
    const connection = {
      onEvent: () => () => {},
      onState: () => () => {},
      offers: () => false,
      capabilities: [],
      request: async (method: string) => {
        asked.push(method);
        return {};
      },
    } as never;
    const state = emptyConversation({ title: 'Coveys' });
    const conversations = { subscribe: () => () => {}, get: () => state, resets: () => 0 } as never;
    const container = win.document.createElement('div');
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    const show = (stopped?: Stopped) =>
      act(async () =>
        root.render(
          createElement(Conversation, { connection, conversations, sessionId: 'p', ...(stopped ? { stopped } : {}) }),
        ),
      );
    await show({ message: REMOVED });
    await act(async () => setDraft('half a thought', 'p', { send: true }));
    expect(asked).not.toContain('turn.submit');
    expect(container.querySelector('textarea')?.value).toBe('half a thought');
    expect(container.textContent).toContain(REMOVED);
    expect(container.textContent).toContain('Not sent, because this conversation is not open.');
    expect(unsentStore.get('p')?.text).toBe('half a thought');
    // Open again, it goes.
    await show();
    await act(async () => setDraft('now', 'p', { send: true }));
    expect(asked).toContain('turn.submit');
    await act(async () => root.unmount());
  });
});
