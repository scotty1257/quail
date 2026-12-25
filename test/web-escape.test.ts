import { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { pageTakesEscape, watchEscape } from '../web/src/escape';
import { unsentStore } from '../web/src/unsent';
import { FakeEvent, type FakeNode, installFakeWindow } from './fake-dom';

/*
 * Escape stops a running turn only when nothing nearer the owner has a use for it, and does one thing per press
 * (#325): the listener's own rules, then the conversation page with its real composer, transcript and Edit.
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
vi.mock('@astryxdesign/core/Chat', async (original) => ({
  ...(await original<object>()),
  ChatLayout: (p: { composer: unknown; children: unknown }) =>
    createElement('div', null, p.children as never, p.composer as never),
  useChatLayoutContext: () => ({ scrollContainerRef: { current: {} } }),
}));
vi.mock('../web/src/views/Bird', () => ({ ChatCorner: () => null, Bird: () => null }));
vi.mock('../web/src/views/Brand', () => ({ EmptyConversation: () => null }));
const page = vi.hoisted(() => ({
  speaking: false,
  /** How often speech was stopped. */
  hushed: 0,
  shown: [] as unknown[],
  followed: 0,
  compare: undefined as ((set: string) => void) | undefined,
}));
vi.mock('../web/src/views/Mockups', () => ({
  useMockupSource: () => page,
  usePictureTaker: () => {},
  MockupsPane: (p: { onCompare: (set: string) => void }) => {
    page.compare = p.onCompare;
    return null;
  },
}));
vi.mock('../web/src/views/MockupCompare', () => ({ MockupCompare: () => null }));
vi.mock('../web/src/voice/speaker', async (original) => ({
  ...(await original<object>()),
  useSpeaking: () => page.speaking,
  stopSpeaking: () => void page.hushed++,
}));
vi.mock('../web/src/follow', () => ({
  followEnd: () => ({ stop: () => {}, follow: () => void page.followed++, show: (el: unknown) => page.shown.push(el) }),
}));

afterAll(() => vi.unstubAllGlobals());

/** The page's body with `target` in it, the listener watching, and what the document says is open over the page. */
function watching(o: { stopPointedAt?: boolean; layer?: boolean; marked?: boolean } = {}) {
  const stop = vi.fn();
  const claimed = vi.fn(() => false);
  const doc = {
    body: win.document.body,
    querySelector: (selector: string) =>
      (selector.includes('send-button') && o.stopPointedAt) ||
      (selector.includes('popover') && o.layer) ||
      (selector.includes('data-marked') && o.marked)
        ? {}
        : null,
  };
  const unwatch = watchEscape({ target: win as never, doc: doc as never, claimed, stop });
  const added: FakeNode[] = [];
  const add = (tag: string, attributes: Record<string, string> = {}, inside: FakeNode = win.document.body) => {
    const node = win.document.createElement(tag);
    for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
    inside.appendChild(node);
    added.push(node);
    return node;
  };
  const press = (target: FakeNode = win.document.body, init: Record<string, unknown> = {}) => {
    const e = new FakeEvent('keydown', { key: 'Escape', ...init });
    target.dispatchEvent(e);
    return e;
  };
  /** Astryx's layers: a listener on the document that claims what nothing under it has. */
  const layers = (e: FakeEvent) => e.preventDefault();
  const undo = () => {
    unwatch();
    win.document.removeEventListener('keydown', layers);
    for (const node of added) node.remove();
  };
  undos.push(undo);
  return { stop, claimed, add, press, tooltipCloses: () => win.document.addEventListener('keydown', layers) };
}
const undos: (() => void)[] = [];
function undoAll() {
  for (const undo of undos.splice(0)) undo();
}
afterEach(undoAll);

describe('watchEscape', () => {
  it('stops on a plain Escape and claims it', () => {
    const w = watching();
    expect(w.press().defaultPrevented).toBe(true);
    expect(w.stop).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['composes a word', { isComposing: true }],
    ['composes a word that only the key code tells of', { keyCode: 229 }],
    ['is held down', { repeat: true }],
  ])('does not stop while the key %s', (_why, init) => {
    const w = watching();
    w.press(undefined, init);
    expect(w.stop).not.toHaveBeenCalled();
  });

  it.each([
    ['a dialog', 'dialog', {}],
    ['something shown as a dialog', 'div', { role: 'dialog' }],
    ['a menu', 'div', { role: 'menu' }],
    ['the terminal', 'div', { class: 'terminal-pane' }],
    ['a part that keeps its Escape, such as the Find bar', 'div', { 'data-keeps-escape': '' }],
  ])('leaves a key pressed inside %s', (_what, tag, attributes) => {
    const w = watching();
    const button = w.add('button', {}, w.add(tag, attributes));
    w.press(button);
    expect(w.stop).not.toHaveBeenCalled();
  });

  it("leaves the Find bar's Escape from its field and its root as well", () => {
    const w = watching();
    const bar = w.add('div', { 'data-keeps-escape': '' });
    w.press(bar);
    w.press(w.add('input', {}, bar));
    expect(w.stop).not.toHaveBeenCalled();
  });

  it('asks whether the page has a use for the key', () => {
    const w = watching();
    w.claimed.mockReturnValue(true);
    w.press();
    expect(w.stop).not.toHaveBeenCalled();
  });

  it("stops although Stop's own tooltip closes with the key, and only then", () => {
    const pointed = watching({ stopPointedAt: true });
    pointed.tooltipCloses();
    pointed.press();
    expect(pointed.stop).toHaveBeenCalledTimes(1);
    undoAll();
    for (const other of [{}, { stopPointedAt: true, layer: true }, { stopPointedAt: true, marked: true }]) {
      const w = watching(other);
      w.tooltipCloses();
      w.press();
      expect(w.stop, JSON.stringify(other)).not.toHaveBeenCalled();
      undoAll();
    }
  });

  it('leaves a key the page claimed, the Delete question say, with the pointer resting on Stop', () => {
    const w = watching({ stopPointedAt: true });
    const question = w.add('fieldset');
    question.addEventListener('keydown', (e) => e.preventDefault());
    w.press(w.add('button', {}, question));
    expect(w.stop).not.toHaveBeenCalled();
  });
});

describe('pageTakesEscape', () => {
  const none = { speaking: false, editing: false, prompt: false, comparing: false };
  it('is true while any of the page’s uses for it is on', () => {
    expect(pageTakesEscape(none)).toBe(false);
    for (const use of Object.keys(none)) expect(pageTakesEscape({ ...none, [use]: true }), use).toBe(true);
  });
});

describe('Escape on the conversation page', () => {
  let createRoot: typeof import('react-dom/client').createRoot;
  let Conversation: typeof import('../web/src/views/Conversation').Conversation;
  let emptyConversation: typeof import('../web/src/store').emptyConversation;
  let mounted: { root: Root; node: FakeNode } | undefined;
  beforeAll(async () => {
    ({ createRoot } = await import('react-dom/client'));
    ({ Conversation } = await import('../web/src/views/Conversation'));
    ({ emptyConversation } = await import('../web/src/store'));
  });
  afterEach(async () => {
    await act(async () => mounted?.root.unmount());
    mounted?.node.remove();
    page.shown.length = 0;
    page.followed = 0;
    page.hushed = 0;
    unsentStore.keep('s', { text: '', attached: [] });
    page.speaking = false;
  });

  async function open() {
    const empty = emptyConversation();
    const blocks = [
      { id: 'u1', kind: 'user', turnId: 't1', text: 'Fix the parser', turn: 1 },
      { id: 'a1', kind: 'assistant', turnId: 't1', text: 'Fixed.', streaming: false, toolCalls: [] },
    ];
    let state = { ...empty, caughtUp: true, transcript: { ...empty.transcript, blocks } } as unknown as typeof empty;
    const listeners = new Set<() => void>();
    const methods: string[] = [];
    const sent: unknown[] = [];
    const connection = {
      onEvent: () => () => {},
      onState: () => () => {},
      offers: () => false,
      capabilities: [],
      request: async (method: string, params?: { text?: string }) => {
        methods.push(method);
        if (params?.text !== undefined) sent.push(params.text);
        return {};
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
    const node = win.document.createElement('div');
    win.document.body.appendChild(node);
    const root = createRoot(node as unknown as Element);
    mounted = { root, node };
    await act(async () =>
      root.render(createElement(Conversation, { connection, conversations, sessionId: 's' } as never)),
    );
    const become = (more: { busy?: boolean; prompts?: unknown[]; mockups?: unknown }) =>
      act(async () => {
        const { busy = state.status.busy, ...rest } = more;
        state = { ...state, ...rest, status: { ...state.status, busy } } as typeof state;
        for (const fn of listeners) fn();
      });
    const press = (init: { isComposing?: boolean; keyCode?: number } = {}) =>
      act(async () => void win.document.body.dispatchEvent(new FakeEvent('keydown', { key: 'Escape', ...init })));
    const click = (el: FakeNode | null) =>
      act(async () => void el?.dispatchEvent(Object.assign(new FakeEvent('click', {}), { detail: 1 })));
    return {
      node,
      become,
      press,
      click,
      sent: () => sent,
      stops: () => methods.filter((m) => m === 'turn.interrupt').length,
    };
  }

  it('stops the turn, but not while a command asks something', async () => {
    const p = await open();
    await p.become({ busy: true });
    await p.press();
    expect(p.stops()).toBe(1);
    await p.become({
      prompts: [{ kind: 'prompt.requested', promptId: 'p1', type: 'pick', title: 'Which model?', items: [] }],
    });
    await p.press();
    expect(p.stops()).toBe(1);
  });

  it('only makes quail quiet while it reads an answer aloud', async () => {
    page.speaking = true;
    const p = await open();
    await p.become({ busy: true });
    await p.press();
    expect(p.stops()).toBe(0);
  });

  it.each([
    ['', { isComposing: true }],
    [', as Safari sends it', { keyCode: 229 }],
  ])('does nothing on the page while it ends a composition%s', async (_how, init) => {
    page.speaking = true;
    const p = await open();
    await p.become({ busy: true });
    const answer = p.node.querySelector('[data-message="a1"]');
    await p.click(answer);
    await p.press(init);
    expect(page.hushed).toBe(0);
    expect(answer?.hasAttribute('data-marked')).toBe(true);
    expect(p.stops()).toBe(0);
    await p.press();
    expect(page.hushed).toBe(1);
    expect(answer?.hasAttribute('data-marked')).toBe(false);
  });

  it('is the edit’s while a message is edited, and the message is brought into sight', async () => {
    const p = await open();
    await p.click(p.node.querySelector('[aria-label="Edit message"]'));
    expect(page.shown.map((el) => (el as FakeNode).dataset.message)).toContain('u1');
    await p.become({ busy: true });
    await p.press();
    expect(p.stops()).toBe(0);
  });

  it('leaves the Copy mark, and the turn, to a question card or Compare over the transcript', async () => {
    const p = await open();
    await p.become({ busy: true, mockups: { sets: [{ name: 'home', versions: [] }] } });
    const answer = p.node.querySelector('[data-message="a1"]');
    await p.click(answer);
    const press = async () => {
      const e = new FakeEvent('keydown', { key: 'Escape' });
      let claimedByMark = false;
      const last = (key: FakeEvent) => {
        claimedByMark = key.defaultPrevented;
      };
      win.document.addEventListener('keydown', last);
      await act(async () => void win.document.body.dispatchEvent(e));
      win.document.removeEventListener('keydown', last);
      return claimedByMark;
    };
    await p.become({
      prompts: [{ kind: 'prompt.requested', promptId: 'p1', type: 'pick', title: 'Which?', items: [] }],
    });
    expect(await press()).toBe(false);
    await p.become({ prompts: [] });
    await act(async () => page.compare?.('home'));
    expect(await press()).toBe(false);
    expect(answer?.hasAttribute('data-marked')).toBe(true);
    expect(p.stops()).toBe(0);
  });

  it('puts out the Copy button a click lit, and the next one stops', async () => {
    const p = await open();
    await p.become({ busy: true });
    const answer = p.node.querySelector('[data-message="a1"]');
    await p.click(answer);
    expect(answer?.hasAttribute('data-marked')).toBe(true);
    await p.press();
    expect(answer?.hasAttribute('data-marked')).toBe(false);
    expect(p.stops()).toBe(0);
    await p.press();
    expect(p.stops()).toBe(1);
  });

  it.each([
    ['goes to the end with a message the owner sends', false, 1],
    ['stays where the owner reads while a message is queued', true, 0],
  ])('%s', async (_what, busy, followed) => {
    unsentStore.keep('s', { text: 'and the tests', attached: [] });
    const p = await open();
    await p.become({ busy });
    const box = p.node.querySelector('.composer-text');
    // Long after the question that a test above answered: right after one, Enter does not send.
    const enter = new FakeEvent('keydown', { key: 'Enter', timeStamp: performance.now() + 1000 });
    await act(async () => void box?.dispatchEvent(enter));
    await vi.waitFor(() => expect(p.sent()).toContain('and the tests'));
    await act(async () => {});
    expect(page.followed).toBe(followed);
  });
});
