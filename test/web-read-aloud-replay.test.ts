import { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Talk, TalkInput } from '../web/src/voice/useTalk';
import { installFakeWindow } from './fake-dom';

/*
 * "Read answers aloud" reads an answer that finished while the page watched. A reopened conversation's history now
 * reaches the page in one render that is already caught up, with its last turn's end in it: that answer is old, and
 * reading it aloud on opening the conversation would be wrong.
 */

const spoken = vi.hoisted(() => [] as string[]);
const cited = vi.hoisted(() => [] as unknown[]);
vi.mock('../web/src/voice/speaker', () => ({
  speakAnswer: async (_request: unknown, markdown: string, _onError: unknown, sources?: unknown) => {
    spoken.push(markdown);
    cited.push(sources);
    return 'done';
  },
  stopSpeaking: () => {},
  useSpeaking: () => false,
  sayPhrase: async () => {},
  warmPhrases: async () => {},
}));

const mic = vi.hoisted(() => ({ speech: (_: 'start' | 'end') => {} }));
vi.mock('../web/src/voice/listen', () => ({
  listen: async (_request: unknown, on: { onSpeech: (e: 'start' | 'end') => void }) => {
    mic.speech = on.onSpeech;
    return { finish: async () => 'fix the test', cancel: () => {} };
  },
}));

const win = installFakeWindow();
let createRoot: typeof import('react-dom/client').createRoot;
let useTalk: typeof import('../web/src/voice/useTalk').useTalk;
let roots: Root[] = [];

beforeAll(async () => {
  ({ createRoot } = await import('react-dom/client'));
  ({ useTalk } = await import('../web/src/voice/useTalk'));
  const { setReadAloud } = await import('../web/src/voice/readaloud');
  setReadAloud(true, undefined);
});

afterEach(async () => {
  for (const root of roots) await act(async () => root.unmount());
  roots = [];
  spoken.length = 0;
  cited.length = 0;
});

type Shown = Pick<TalkInput, 'caughtUp' | 'ended' | 'blocks'>;

let talk: Talk;

function Harness(shown: Shown) {
  talk = useTalk({
    request: (async () => ({ turnId: 't1' })) as unknown as TalkInput['request'],
    sessionId: 's',
    available: true,
    busy: false,
    approvalWaiting: false,
    inTouch: () => true,
    onError: () => {},
    ...shown,
  });
  return null;
}

async function mount(first: Shown) {
  const root = createRoot(win.document.createElement('div') as unknown as Element);
  roots.push(root);
  const show = (shown: Shown) => act(async () => root.render(createElement(Harness, shown)));
  await show(first);
  return show;
}

const answered = (turnId: string, text: string) => ({
  ended: { turnId, outcome: 'done' as const },
  blocks: [{ kind: 'assistant', turnId, text }],
});

describe('reading answers aloud after a replay', () => {
  it('does not read the last answer of a history that arrives already caught up', async () => {
    const show = await mount({ caughtUp: false, blocks: [] });
    await show({ caughtUp: true, ...answered('saved-3', 'An old answer.') });
    expect(spoken).toEqual([]);
  });

  it('reads an answer that finishes once the page has caught up', async () => {
    const show = await mount({ caughtUp: false, blocks: [] });
    await show({ caughtUp: true, ...answered('saved-3', 'An old answer.') });
    await show({ caughtUp: true, ...answered('t1', 'A new answer.') });
    expect(spoken).toEqual(['A new answer.']);
  });

  it('reads nothing of a turn whose work goes on in the turn of a message sent into it, then its answer', async () => {
    const show = await mount({ caughtUp: true, blocks: [] });
    const cut = answered('t1', 'I will look at the tests first.');
    await show({ caughtUp: true, ...cut, ended: { ...cut.ended, goesOn: true } });
    expect(spoken).toEqual([]);
    await show({ caughtUp: true, ...answered('t2', 'Done, with tabs.') });
    expect(spoken).toEqual(['Done, with tabs.']);
  });

  it('answers what was said in Talk at the end of the turn that carried the work on', async () => {
    const show = await mount({ caughtUp: true, blocks: [] });
    await act(async () => talk.toggle());
    await act(async () => mic.speech('end'));
    expect(talk.phase).toBe('thinking');
    const cut = answered('t1', 'I will look at the tests first.');
    await show({ caughtUp: true, ...cut, ended: { ...cut.ended, goesOn: true } });
    expect(talk.phase).toBe('thinking');
    expect(spoken).toEqual([]);
    await show({ caughtUp: true, ...answered('t2', 'Done, with tabs.') });
    expect(spoken).toEqual(['Done, with tabs.']);
  });
});

describe('the sources of an answer that is read aloud', () => {
  const sources = [{ title: 'Menu | Yelp', url: 'https://yelp.com/a' }];
  const searched = (turnId: string) => ({
    ended: { turnId, outcome: 'done' as const },
    blocks: [
      { kind: 'tool', turnId, sources },
      { kind: 'assistant', turnId, text: 'Open at 9 [1].' },
    ],
  });

  it('go with the answer, and not with one that searched nothing', async () => {
    const show = await mount({ caughtUp: true, blocks: [] });
    await show({ caughtUp: true, ...searched('t1') });
    await show({ caughtUp: true, ...answered('t2', 'Yes.') });
    expect(cited).toEqual([sources, undefined]);
  });

  it('go with the answer in Talk', async () => {
    const show = await mount({ caughtUp: true, blocks: [] });
    await act(async () => talk.toggle());
    await act(async () => mic.speech('end'));
    await show({ caughtUp: true, ...searched('t1') });
    expect(spoken).toEqual(['Open at 9 [1].']);
    expect(cited).toEqual([sources]);
  });
});
