import { act, createElement } from 'react';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import type { ComposerController } from '../web/src/composing';
import { FakeEvent, installFakeWindow } from './fake-dom';

/*
 * /say stop in a conversation goes quiet the way Escape does. While Talk is speaking that has to go through Talk,
 * which then listens again: silenced behind its back, it would wait forever for an answer to end.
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

const voice = vi.hoisted(() => ({ phase: 'off', canQuiet: false, speaking: true, interrupt: vi.fn(), stop: vi.fn() }));
const shown = vi.hoisted(() => ({ composer: undefined as ComposerController | undefined, escapeTaken: false }));
vi.mock('../web/src/voice/useTalk', () => ({
  useTalk: () => ({
    phase: voice.phase,
    canQuiet: voice.canQuiet,
    level: 0,
    toggle: () => {},
    interrupt: voice.interrupt,
  }),
}));
vi.mock('../web/src/voice/speaker', () => ({ stopSpeaking: voice.stop, useSpeaking: () => voice.speaking }));
vi.mock('../web/src/views/Composer', () => ({
  Composer: (p: { controller: ComposerController; escapeTaken: boolean }) => {
    shown.composer = p.controller;
    shown.escapeTaken = p.escapeTaken;
    return null;
  },
}));
vi.mock('@astryxdesign/core/Chat', async (original) => ({
  ...(await original<object>()),
  ChatLayout: (p: { composer: unknown }) => createElement('div', null, p.composer as never),
  useChatLayoutContext: () => null,
}));
vi.mock('../web/src/views/Bird', () => ({ ChatCorner: () => null, Bird: () => null }));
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
beforeEach(() => {
  voice.interrupt.mockClear();
  voice.stop.mockClear();
  Object.assign(voice, { canQuiet: false, speaking: true });
});

it.each([
  { phase: 'speaking', interrupts: 1, stops: 0 },
  // What quail says while it works is Talk's too: stopped there, it stays quiet for the rest of the turn.
  { phase: 'thinking', interrupts: 1, stops: 0 },
  { phase: 'off', interrupts: 0, stops: 1 },
])('with Talk $phase', async ({ phase, interrupts, stops }) => {
  voice.phase = phase;
  const { sent, root } = await open();
  await act(async () => {
    shown.composer?.type('/say stop');
    await shown.composer?.submit();
  });
  expect(voice.interrupt).toHaveBeenCalledTimes(interrupts);
  expect(voice.stop).toHaveBeenCalledTimes(stops);
  expect(sent.filter((m) => m === 'command.invoke')).toEqual([]);
  await act(async () => root.unmount());
});

// Just after a phrase ends, the owner who reaches for Escape means the phrase: it must not stop the turn.
it.each([
  { canQuiet: true, interrupts: 1 },
  { canQuiet: false, interrupts: 0 },
])('Escape while Talk thinks in silence, with something to quiet: $canQuiet', async ({ canQuiet, interrupts }) => {
  Object.assign(voice, { phase: 'thinking', canQuiet, speaking: false });
  const { root } = await open();
  expect(shown.escapeTaken).toBe(canQuiet);
  await act(async () => void win.document.body.dispatchEvent(new FakeEvent('keydown', { key: 'Escape' })));
  expect(voice.interrupt).toHaveBeenCalledTimes(interrupts);
  await act(async () => root.unmount());
});

/** The conversation's page, and the requests it makes. */
async function open() {
  const sent: string[] = [];
  const connection = {
    onEvent: () => () => {},
    onState: () => () => {},
    offers: () => true,
    capabilities: ['voice'],
    request: async (method: string) => {
      sent.push(method);
      return {};
    },
  } as never;
  const state = emptyConversation();
  const conversations = { subscribe: () => () => {}, get: () => state, resets: () => 0 } as never;
  const container = win.document.createElement('div');
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  const props = { connection, conversations, sessionId: 's1', onGo: () => {} };
  await act(async () => root.render(createElement(Conversation, props)));
  return { sent, root };
}
