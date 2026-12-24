import { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Connection, EventFrame } from '../web/src/connection';
import { nextAnswer } from '../web/src/questionfocus';
import { unsentStore } from '../web/src/unsent';
import { FakeEvent, type FakeNode, installFakeWindow } from './fake-dom';

/*
 * The questions slash commands ask (/model, /rewind, /delete), on the real conversation page with its real composer:
 * which of several is shown (#410), and answering one with the keyboard alone (#411).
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
/** The commands the page ran that have not replied: the engine replies once the question is answered. */
const running: (() => void)[] = [];
const finish = () => act(async () => running.splice(0).forEach((done) => void done()));
/** A phone: its pointer is a finger. */
let touch = false;
vi.stubGlobal('matchMedia', (query: string) => ({
  matches: query === '(pointer: coarse)' && touch,
  addEventListener: () => {},
  removeEventListener: () => {},
}));
/** The page's clock, which stands still until a test lets time pass. */
let clock = 1000;
const pass = (ms: number) => {
  clock += ms;
};
vi.spyOn(performance, 'now').mockImplementation(() => clock);
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  // Past what the last test's answer holds back.
  pass(1000);
});
beforeAll(async () => {
  ({ createRoot } = await import('react-dom/client'));
  ({ Conversation } = await import('../web/src/views/Conversation'));
  ({ Conversations } = await import('../web/src/store'));
});
afterEach(async () => {
  await finish();
  await act(async () => mounted?.root.unmount());
  mounted?.node.remove();
  mounted = undefined;
  win.document.activeElement = win.document.body;
  touch = false;
  vi.useRealTimers();
  unsentStore.keep('s', { text: '', attached: [] });
});
afterAll(() => vi.unstubAllGlobals());

interface Asked {
  type?: 'pick' | 'confirm';
  title: string;
  labels?: string[];
}

/** The page on a new conversation, fed by hand: `ask` and `close` are the engine's frames, `requests` what it sent. */
async function open() {
  const listeners = new Set<(f: EventFrame) => void>();
  const requests: { method: string; params: Record<string, unknown> }[] = [];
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
      requests.push({ method, params });
      if (method === 'command.invoke') return new Promise((done) => running.push(() => done({ ran: true })));
      return method === 'session.open' ? { sessionId: 's', mode: 'code', model: 'm', title: 'T' } : {};
    },
  } as unknown as Connection;
  const conversations = new Conversations(connection);
  await conversations.open({} as never);
  let seq = 0;
  const send = (controller: object) =>
    act(async () => {
      const f = { kind: 'event', sessionId: 's', seq: ++seq, controller } as unknown as EventFrame;
      for (const fn of listeners) fn(f);
    });
  const node = win.document.createElement('div');
  win.document.body.appendChild(node);
  const root = createRoot(node as unknown as Element);
  mounted = { root, node };
  await act(async () => root.render(createElement(Conversation, { connection, conversations, sessionId: 's' })));
  const card = () => node.querySelector('.prompt');
  const box = node.querySelector('.composer-text') as FakeNode;
  await act(async () => box.focus());
  const press = async (key: string, init: ConstructorParameters<typeof FakeEvent>[1] = {}) => {
    const e = new FakeEvent('keydown', { key, ...init });
    await act(async () => void (win.document.activeElement ?? win.document.body).dispatchEvent(e));
    return e;
  };
  const type = (text: string, into: FakeNode = box) =>
    act(async () => {
      into.value = text;
      into.setSelectionRange(text.length, text.length);
      into.dispatchEvent(new FakeEvent('input'));
    });
  return {
    node,
    card,
    box,
    press,
    type,
    /** Runs a command from the box, as the owner does: the trailing space closes the menu of commands. */
    run: async (line: string) => {
      await type(`${line} `);
      await press('Enter');
    },
    focused: () => win.document.activeElement as FakeNode,
    sent: (method: string) => requests.filter((r) => r.method === method).map((r) => r.params),
    ask: (promptId: string, { type = 'pick', title, labels = ['One', 'Two'] }: Asked) =>
      send({
        kind: 'prompt.requested',
        promptId,
        type,
        title,
        items: labels.map((label) => ({ label, value: label.toLowerCase() })),
      }),
    close: (promptId: string) => send({ kind: 'prompt.closed', promptId }),
    /** The model asks to run a command; once answered, the engine says so. */
    approval: (decisionId: string) =>
      send({
        kind: 'approval.requested',
        decisionId,
        tool: 'run_command',
        label: 'ls',
        command: 'ls',
        risk: 'exec',
        choices: ['yes', 'no'],
      }),
    answered: (decisionId: string) => send({ kind: 'approval.answered', decisionId, answer: 'yes' }),
    answers: () => requests.filter((r) => r.method === 'prompt.answer').map((r) => [r.params.promptId, r.params.value]),
    click: (label: string, detail = 1) => {
      const button = [...(card()?.querySelectorAll('button') ?? [])].find((b) => b.textContent.startsWith(label));
      if (!button) throw new Error(`no ${label} in the question: ${card()?.textContent}`);
      return act(async () => void button.dispatchEvent(Object.assign(new FakeEvent('click'), { detail })));
    },
  };
}

describe('several questions at once', () => {
  it('shows the oldest until it is closed, says others wait, and then shows the next', async () => {
    const p = await open();
    await p.ask('p1', { type: 'confirm', title: 'Delete message 1?', labels: ['No', 'Yes'] });
    expect(p.card()?.textContent).not.toContain('after this');
    // The one being read is never swapped for another under the owner's finger.
    await p.ask('p2', { title: 'Model' });
    expect(p.card()?.textContent).toContain('Delete message 1?');
    expect(p.card()?.textContent).not.toContain('Model');
    expect(p.card()?.textContent).toContain('1 more question after this one');
    await p.ask('p3', { title: 'Rewind to before…' });
    expect(p.card()?.textContent).toContain('2 more questions after this one');

    await p.click('No');
    expect(p.answers()).toEqual([['p1', 'no']]);
    await p.close('p1');
    expect(p.card()?.textContent).toContain('Model');
    await p.close('p2');
    expect(p.card()?.textContent).toContain('Rewind to before…');
    await p.close('p3');
    expect(p.card()).toBeNull();
  });

  it('does not take the second press of a double click on one for an answer to the next', async () => {
    const p = await open();
    await p.ask('p1', { title: 'Model' });
    await p.ask('p2', { type: 'confirm', title: 'Delete message 1?', labels: ['Yes', 'No'] });
    await p.click('One');
    await p.close('p1');
    await p.click('Yes', 2);
    expect(p.answers()).toEqual([['p1', 'one']]);
    pass(1000);
    await p.click('Yes');
    expect(p.answers()).toEqual([
      ['p1', 'one'],
      ['p2', 'yes'],
    ]);
  });
});

describe('a question that has just taken the place of another', () => {
  const next = async () => {
    const p = await open();
    await p.ask('p1', { title: 'Model' });
    await p.ask('p2', { title: 'Rewind to before…' });
    await p.click('One');
    await p.close('p1');
    return p;
  };

  it('takes no answer at first: a phone may count each tap of a double tap as a first one', async () => {
    const p = await next();
    pass(250);
    await p.click('Two', 1);
    expect(p.answers()).toEqual([['p1', 'one']]);
    pass(250);
    await p.click('Two', 1);
    expect(p.answers()).toEqual([
      ['p1', 'one'],
      ['p2', 'two'],
    ]);
  });

  it('is not cancelled by a second Escape meant for the one before', async () => {
    const p = await next();
    await p.press('Escape');
    expect(p.answers()).toEqual([['p1', 'one']]);
    pass(500);
    await p.press('Escape');
    expect(p.answers().at(-1)).toEqual(['p2', null]);
  });

  it('takes an answer at once when none was before it', async () => {
    const p = await open();
    await p.ask('p1', { title: 'Model' });
    await p.click('One');
    expect(p.answers()).toEqual([['p1', 'one']]);
  });
});

describe('answering a question from the keyboard', () => {
  const DELETE: Asked = { title: 'Delete message 1?', labels: ['No, keep it', 'Yes, delete it'] };
  const LONG: Asked = { title: 'Model', labels: Array.from({ length: 20 }, (_, i) => `model-${i}`) };

  it('takes the focus when this page asked for it, moves through the answers and gives the box the focus back', async () => {
    const p = await open();
    await p.run('/delete');
    expect(p.sent('command.invoke')).toMatchObject([{ line: '/delete' }]);
    await p.ask('p1', DELETE);
    expect(p.focused()).toBe(p.card());
    const at = async (key: string) => {
      const e = await p.press(key);
      expect(e.defaultPrevented, key).toBe(true);
      return p.focused().textContent;
    };
    expect(await at('ArrowDown')).toBe('No, keep it');
    expect(await at('ArrowDown')).toBe('Yes, delete it');
    expect(await at('ArrowDown')).toBe('No, keep it');
    expect(await at('ArrowUp')).toBe('Yes, delete it');
    await p.click('Yes');
    await p.close('p1');
    await finish();
    expect(p.answers()).toEqual([['p1', 'yes, delete it']]);
    expect(p.focused()).toBe(p.box);
  });

  it('answers nothing on an Enter that came for something else, before an answer was chosen', async () => {
    const p = await open();
    await p.run('/delete');
    await p.ask('p1', DELETE);
    const e = await p.press('Enter');
    expect(e.defaultPrevented).toBe(false);
    expect(p.focused().tagName.toLowerCase()).not.toBe('button');
    expect(p.answers()).toEqual([]);
  });

  it('leaves the focus with a message being typed, which Enter then sends, and its words where they are', async () => {
    const p = await open();
    await p.run('/delete');
    await p.type('and then');
    await p.ask('p1', DELETE);
    expect(p.focused()).toBe(p.box);
    await p.press('Enter');
    expect(p.answers()).toEqual([]);
    expect(p.sent('turn.submit')).toMatchObject([{ text: 'and then' }]);

    await p.type('half a thought');
    await act(async () => p.card()?.querySelector('button')?.focus());
    await p.click('No');
    await p.close('p1');
    expect(p.focused()).toBe(p.box);
    expect(p.box.value).toBe('half a thought');
  });

  it('does not send the half-written message when the Enter that answered is held', async () => {
    const p = await open();
    await p.run('/delete');
    await p.type('half a thought');
    await p.ask('p1', DELETE);
    await act(async () => p.card()?.querySelector('button')?.focus());
    await p.click('No');
    await p.close('p1');
    expect(p.focused()).toBe(p.box);
    const e = await p.press('Enter', { repeat: true });
    expect(e.defaultPrevented).toBe(true);
    expect(p.sent('turn.submit')).toEqual([]);
    expect(p.box.value).toBe('half a thought');
    // Held, Shift+Enter goes on adding lines, and a new press sends.
    expect((await p.press('Enter', { repeat: true, shiftKey: true })).defaultPrevented).toBe(false);
    pass(500);
    await p.press('Enter');
    expect(p.sent('turn.submit')).toMatchObject([{ text: 'half a thought' }]);
  });

  it('does not send it either when Enter was pressed twice to answer, the second press in the message box', async () => {
    const p = await open();
    await p.run('/delete');
    await p.type('half a thought');
    await p.ask('p1', DELETE);
    await act(async () => p.card()?.querySelector('button')?.focus());
    await p.click('No');
    await p.close('p1');
    expect(p.focused()).toBe(p.box);
    pass(140);
    expect((await p.press('Enter')).defaultPrevented).toBe(true);
    expect(p.sent('turn.submit')).toEqual([]);
    expect(p.box.value).toBe('half a thought');
    // A line can be added at once.
    expect((await p.press('Enter', { shiftKey: true })).defaultPrevented).toBe(false);
    pass(300);
    await p.press('Enter');
    expect(p.sent('turn.submit')).toMatchObject([{ text: 'half a thought' }]);
  });

  it('does not send it when the key that allowed a call was pressed twice', async () => {
    const p = await open();
    await p.type('half a thought');
    await p.approval('d1');
    await p.press('Enter', { metaKey: true, timeStamp: await win.read() });
    expect(p.sent('decision.answer')).toMatchObject([{ decisionId: 'd1', answer: 'yes' }]);
    // Before the engine's word that it was answered, and after it.
    pass(60);
    expect((await p.press('Enter', { metaKey: true })).defaultPrevented).toBe(true);
    await p.answered('d1');
    pass(60);
    expect((await p.press('Enter', { metaKey: true })).defaultPrevented).toBe(true);
    expect(p.sent('decision.answer')).toHaveLength(1);
    expect(p.sent('turn.submit')).toEqual([]);
    expect(p.box.value).toBe('half a thought');
    pass(400);
    await p.press('Enter', { metaKey: true });
    expect(p.sent('turn.submit')).toMatchObject([{ text: 'half a thought' }]);
  });

  it('leaves the keys of an input method alone, whose arrows go through its own list', async () => {
    const p = await open();
    await p.run('/model');
    await p.ask('p1', LONG);
    const search = p.focused();
    const e = await p.press('ArrowDown', { isComposing: true });
    expect(e.defaultPrevented).toBe(false);
    expect(p.focused()).toBe(search);
  });

  it('gives the box the focus for words typed at the question', async () => {
    const p = await open();
    await p.run('/delete');
    await p.ask('p1', DELETE);
    await p.press('ArrowDown');
    await p.press('w', { shiftKey: true });
    expect(p.focused()).toBe(p.box);
  });

  it("leaves the focus alone for another device's question", async () => {
    const p = await open();
    await p.ask('p1', LONG);
    expect(p.focused()).toBe(p.box);
    await p.close('p1');
    expect(p.focused()).toBe(p.box);
  });

  it("does not take the focus to the box when another device's question went and nothing had it", async () => {
    const p = await open();
    await act(async () => p.box.blur());
    await p.ask('p1', DELETE);
    await p.close('p1');
    expect(p.focused()).toBe(win.document.body);
  });

  it('does not switch Auto on with Shift+Tab while it waits, and does again after', async () => {
    const p = await open();
    await p.ask('p1', DELETE);
    const e = await p.press('Tab', { shiftKey: true });
    // Left to the browser, which moves the focus back to the card above.
    expect(e.defaultPrevented).toBe(false);
    expect(p.sent('session.setAuto')).toEqual([]);
    await p.close('p1');
    await p.press('Tab', { shiftKey: true });
    expect(p.sent('session.setAuto')).toMatchObject([{ auto: true }]);
  });

  it('starts a long list in its search box, where Enter takes a match only once something is typed', async () => {
    const p = await open();
    await p.run('/model');
    await p.ask('p1', LONG);
    const search = p.card()?.querySelector('input') as FakeNode;
    expect(p.focused()).toBe(search);
    await p.press('Enter');
    expect(p.answers()).toEqual([]);
    await p.press('ArrowDown');
    expect(p.focused().textContent).toBe('model-0');
    // As in the terminal, typing narrows the list from anywhere in it.
    await p.press('7');
    expect(p.focused()).toBe(search);
    await p.type('model-7', search);
    await p.press('Enter');
    expect(p.answers()).toEqual([['p1', 'model-7']]);
  });

  it('goes on to the next question in line with the keyboard still in it', async () => {
    const p = await open();
    await p.run('/delete');
    await p.run('/rewind');
    await p.ask('p1', DELETE);
    await p.ask('p2', { title: 'Rewind to before…' });
    await p.press('ArrowDown');
    await p.type('typed meanwhile');
    await p.click('No');
    await p.close('p1');
    expect(p.card()?.textContent).toContain('Rewind');
    expect(p.focused()).toBe(p.card());
  });

  it('moves no focus on a touch screen, whose keyboard would come and go with it', async () => {
    touch = true;
    const p = await open();
    await p.run('/model');
    await p.ask('p1', LONG);
    expect(p.focused()).toBe(p.box);
    await act(async () => p.box.blur());
    await p.close('p1');
    expect(p.focused()).toBe(win.document.body);
  });
});

describe('nextAnswer', () => {
  const at = (key: string, from: number, typing = false) => nextAnswer(key, { at: from, count: 3, typing });
  it('goes round the answers with either pair of arrows, from outside them to the nearest end', () => {
    expect([at('ArrowDown', -1), at('ArrowDown', 0), at('ArrowDown', 2)]).toEqual([0, 1, 0]);
    expect([at('ArrowUp', -1), at('ArrowUp', 2), at('ArrowUp', 0)]).toEqual([2, 1, 2]);
    expect([at('ArrowRight', 0), at('ArrowLeft', 0)]).toEqual([1, 2]);
  });

  it('leaves every other key, and in the search box left and right, which move the caret', () => {
    expect([at('Enter', 0), at('Tab', 0), at('a', 0)]).toEqual([undefined, undefined, undefined]);
    expect([at('ArrowRight', -1, true), at('ArrowLeft', -1, true), at('ArrowDown', -1, true)]).toEqual([
      undefined,
      undefined,
      0,
    ]);
    expect(nextAnswer('ArrowDown', { at: -1, count: 0, typing: true })).toBeUndefined();
  });
});
