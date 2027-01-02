import { act, createElement } from 'react';
import { expect, it, vi } from 'vitest';
import type { Talk, TalkInput } from '../web/src/voice/useTalk';
import { installFakeWindow } from './fake-dom';

/*
 * What Talk sends. A turn may have started that the page has not heard of yet (a message typed a moment ago, another
 * device's): the words said must wait their turn, since a refused send turns Talk off and loses them.
 */

const mic = vi.hoisted(() => ({ speech: (_: 'start' | 'end') => {} }));
vi.mock('../web/src/voice/listen', () => ({
  listen: async (_request: unknown, on: { onSpeech: (e: 'start' | 'end') => void }) => {
    mic.speech = on.onSpeech;
    return { finish: async () => 'what is next today', cancel: () => {} };
  },
}));

const win = installFakeWindow();

const sent: [string, unknown][] = [];
let refusal: Error | undefined;
const input: TalkInput = {
  request: (async (method: string, params: unknown) => {
    // The progress phrases, which are made while Talk listens.
    if (method === 'voice.synthesize') throw new Error('No voice.');
    sent.push([method, params]);
    if (refusal) throw refusal;
    return { queued: true };
  }) as never,
  sessionId: 's',
  available: true,
  busy: false,
  approvalWaiting: false,
  blocks: [],
  caughtUp: true,
  inTouch: () => true,
  onError: () => {},
};

/** Runs Talk for the conversation above and hands it to `keep` on every draw. */
function Harness(p: { useTalk: (input: TalkInput) => Talk; keep: (talk: Talk) => void }) {
  p.keep(p.useTalk(input));
  return null;
}

it('asks for what was said to be queued, though the page thinks quail is idle', async () => {
  const { createRoot } = await import('react-dom/client');
  const { useTalk } = await import('../web/src/voice/useTalk');
  let talk: Talk | undefined;
  const keep = (t: Talk) => {
    talk = t;
  };
  const root = createRoot(win.document.createElement('div') as unknown as Element);
  await act(async () => root.render(createElement(Harness, { useTalk, keep })));
  await act(async () => talk?.toggle());
  await act(async () => mic.speech('end'));
  await act(async () => root.unmount());
  expect(sent).toEqual([['turn.submit', { sessionId: 's', text: 'what is next today', spoken: true, queue: true }]]);
});

it('puts what was said in the message box when it could not be sent, and says why', async () => {
  const { createRoot } = await import('react-dom/client');
  const { useTalk } = await import('../web/src/voice/useTalk');
  const { unsentStore } = await import('../web/src/unsent');
  const added: string[] = [];
  const said: string[] = [];
  const left = unsentStore.live('s', { add: (late) => added.push(late.text), error: (m) => said.push(m) });
  refusal = new Error('Quail is stopping.');
  let talk: Talk | undefined;
  const keep = (t: Talk) => {
    talk = t;
  };
  const root = createRoot(win.document.createElement('div') as unknown as Element);
  await act(async () => root.render(createElement(Harness, { useTalk, keep })));
  await act(async () => talk?.toggle());
  await act(async () => mic.speech('end'));
  expect(talk?.phase).toBe('off');
  expect(added).toEqual(['what is next today']);
  expect(said).toEqual(['Quail is stopping.']);
  await act(async () => root.unmount());
  left();
});
