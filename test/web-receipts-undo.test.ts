import { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { EffectView } from '../src/interaction/assistant';
import type { Block } from '../src/interaction/blocks';
import type { Connection } from '../web/src/connection';
import { FakeEvent, type FakeNode, installFakeWindow } from './fake-dom';

/*
 * Pressing Undo on the row of an act in a chat, on the real transcript with its real useReceipts: what the engine
 * said shows under it, a failure says why and leaves the button, and the row is asked again after each press until
 * it is put back.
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

let createRoot: typeof import('react-dom/client').createRoot;
let Transcript: typeof import('../web/src/views/Transcript').Transcript;
let useReceipts: typeof import('../web/src/receipts').useReceipts;
let mounted: Root | undefined;
beforeAll(async () => {
  ({ createRoot } = await import('react-dom/client'));
  ({ Transcript } = await import('../web/src/views/Transcript'));
  ({ useReceipts } = await import('../web/src/receipts'));
});
afterEach(async () => {
  await act(async () => mounted?.unmount());
  mounted = undefined;
});
afterAll(() => vi.unstubAllGlobals());

const TITLE = 'Add an event: Dentist';
const view = (over: Partial<EffectView>): EffectView => ({
  id: 41,
  digest: 'x',
  kind: 'event.add',
  shown: { title: TITLE, rows: [] },
  state: 'done',
  because: [],
  receipt: 'Added to the calendar Home: Dentist.',
  at: 0,
  can: ['takeBack'],
  ...over,
});

const blocks: Block[] = [
  { id: 't:1', kind: 'user', turnId: 't', text: 'put the dentist on Thursday' },
  {
    id: 't:2',
    kind: 'tool',
    turnId: 't',
    callId: 'c1',
    name: 'reminders',
    label: 'add_event',
    state: 'done',
    effect: 41,
  },
];

/** The page as the conversation draws it: the transcript with the rows its acts have, from the engine. */
function Page({ request }: { request: Connection['request'] }) {
  const receipts = useReceipts(request, [41], 's1');
  return createElement(Transcript, { blocks, onAnswer: async () => true, mode: 'chat', receipts });
}

describe('Undo on the row of an act', () => {
  it('shows what the engine said, and a failure, and asks for the row again until it is put back', async () => {
    let row = view({});
    const tries: Array<() => Promise<unknown>> = [
      async () => {
        throw new Error('Calendar did not answer, so the event is still there. Try Undo again.');
      },
      async () => {
        row = view({ state: 'undone', can: [] });
        return { text: 'Taken off the calendar Home: Dentist.' };
      },
    ];
    const asked: Array<[string, unknown]> = [];
    const request = vi.fn(async (method: string, params: unknown) => {
      asked.push([method, params]);
      if (method === 'assistant.receipts') return { receipts: [row] };
      if (method === 'assistant.takeBack') return tries.shift()?.();
      throw new Error(`not asked here: ${method}`);
    }) as unknown as Connection['request'];

    const container = win.document.createElement('div');
    win.document.body.appendChild(container);
    mounted = createRoot(container as unknown as Element);
    await act(async () => mounted?.render(createElement(Page, { request })));
    const undo = () => container.querySelectorAll('button').find((b: FakeNode) => b.textContent === 'Undo');
    const told = () => container.querySelector('.effect-told')?.textContent;
    expect(container.querySelector('.effect-receipt')?.textContent).toContain('Added to the calendar Home: Dentist.');
    expect(asked).toEqual([['assistant.receipts', { ids: [41] }]]);

    await act(async () => void undo()?.dispatchEvent(new FakeEvent('click')));
    expect(told()).toBe('Calendar did not answer, so the event is still there. Try Undo again.');
    expect(undo()).toBeDefined();
    expect(asked.slice(1)).toEqual([
      ['assistant.takeBack', { id: 41 }],
      ['assistant.receipts', { ids: [41] }],
    ]);

    await act(async () => void undo()?.dispatchEvent(new FakeEvent('click')));
    expect(told()).toBe('Taken off the calendar Home: Dentist.');
    expect(container.querySelector('.effect-receipt')?.textContent).toContain(`Put back: ${TITLE}.`);
    expect(undo()).toBeUndefined();
    expect(container.querySelectorAll('button').some((b: FakeNode) => /Undo|Stop/.test(b.textContent))).toBe(false);
    expect(asked.slice(3)).toEqual([
      ['assistant.takeBack', { id: 41 }],
      ['assistant.receipts', { ids: [41] }],
    ]);
  });
});
