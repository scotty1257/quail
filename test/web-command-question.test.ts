import { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Connection, EventFrame } from '../web/src/connection';
import { forgetUnsentIn } from '../web/src/unsent';
import { FakeEvent, type FakeNode, installFakeWindow } from './fake-dom';

/*
 * The questions slash commands ask (/model, /rewind, /delete), on the real conversation page with its real composer:
 * which of several is shown (#410).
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
beforeAll(async () => {
  ({ createRoot } = await import('react-dom/client'));
  ({ Conversation } = await import('../web/src/views/Conversation'));
  ({ Conversations } = await import('../web/src/store'));
});
afterEach(async () => {
  await act(async () => mounted?.root.unmount());
  mounted?.node.remove();
  mounted = undefined;
  forgetUnsentIn('s');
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
  return {
    node,
    card,
    ask: (promptId: string, { type = 'pick', title, labels = ['One', 'Two'] }: Asked) =>
      send({
        kind: 'prompt.requested',
        promptId,
        type,
        title,
        items: labels.map((label) => ({ label, value: label.toLowerCase() })),
      }),
    close: (promptId: string) => send({ kind: 'prompt.closed', promptId }),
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
    await p.click('Yes');
    expect(p.answers()).toEqual([
      ['p1', 'one'],
      ['p2', 'yes'],
    ]);
  });
});
