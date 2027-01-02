import { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Dictation } from '../web/src/voice/useDictation';
import { installFakeWindow } from './fake-dom';

/*
 * The mic button works while Talk thinks, so what quail says then must wait for the dictation's mic to close: it would
 * be written down with the owner's words. However the mic closes, quail may speak again.
 */

const fake = vi.hoisted(() => ({
  played: [] as string[],
  /** Why the mic can't be opened, if it can't. */
  refusal: undefined as Error | undefined,
  full: () => {},
}));
vi.mock('../web/src/voice/listen', () => ({
  listen: async (_request: unknown, on: { onFull: () => void }) => {
    if (fake.refusal) throw fake.refusal;
    fake.full = on.onFull;
    return { finish: async () => 'some words', cancel: async () => {} };
  },
}));
vi.mock('../web/src/voice/player', async (original) => ({
  ...(await original<object>()),
  synthesizer: () => async (text: string) => new TextEncoder().encode(text),
  audioSink: () => ({
    play: async (wav: Uint8Array) => void fake.played.push(new TextDecoder().decode(wav)),
    stop: () => {},
  }),
}));

const win = installFakeWindow();
let createRoot: typeof import('react-dom/client').createRoot;
let useDictation: typeof import('../web/src/voice/useDictation').useDictation;
let sayPhrase: typeof import('../web/src/voice/speaker').sayPhrase;
beforeAll(async () => {
  ({ createRoot } = await import('react-dom/client'));
  ({ useDictation } = await import('../web/src/voice/useDictation'));
  ({ sayPhrase } = await import('../web/src/voice/speaker'));
});

const request = (async () => ({})) as never;
let root: Root | undefined;
let dictation: Dictation;
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  fake.refusal = undefined;
});

function Harness() {
  dictation = useDictation({ request, onText: () => {}, onError: () => {} });
  return null;
}

/** Whether quail is heard when it has something to say now. */
async function isHeard(): Promise<boolean> {
  fake.played.length = 0;
  await sayPhrase('Let me see.', { request, wanted: () => true });
  return fake.played.length > 0;
}

/** Presses the mic button of a page that has just opened. */
async function dictate() {
  root = createRoot(win.document.createElement('div') as unknown as Element);
  await act(async () => root?.render(createElement(Harness)));
  expect(await isHeard()).toBe(true);
  await act(async () => dictation.toggle());
}

describe('what quail says while the owner dictates', () => {
  it.each([
    { how: 'the recording is stopped', close: () => dictation.stop() },
    { how: 'it is thrown away', close: () => dictation.cancel() },
    { how: 'it is full', close: () => fake.full() },
    { how: 'the page is left', close: () => root?.unmount() },
  ])('waits for the mic to close: $how', async ({ close }) => {
    await dictate();
    expect(dictation.phase).toBe('recording');
    expect(await isHeard()).toBe(false);
    await act(async () => close());
    expect(await isHeard()).toBe(true);
  });

  it('goes on when the mic could not be opened', async () => {
    fake.refusal = new Error('No microphone.');
    await dictate();
    expect(dictation.phase).toBe('idle');
    expect(await isHeard()).toBe(true);
  });
});
