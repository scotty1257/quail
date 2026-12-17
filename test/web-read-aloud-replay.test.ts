import { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { TalkInput } from '../web/src/voice/useTalk';
import { installFakeWindow } from './fake-dom';

/*
 * "Read answers aloud" reads an answer that finished while the page watched. A reopened conversation's history now
 * reaches the page in one render that is already caught up, with its last turn's end in it: that answer is old, and
 * reading it aloud on opening the conversation would be wrong.
 */

const spoken = vi.hoisted(() => [] as string[]);
vi.mock('../web/src/voice/speaker', () => ({
  speakAnswer: async (_request: unknown, markdown: string) => {
    spoken.push(markdown);
    return 'done';
  },
  stopSpeaking: () => {},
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
});

type Shown = Pick<TalkInput, 'caughtUp' | 'ended' | 'blocks'>;

function Harness(shown: Shown) {
  useTalk({
    request: (async () => ({})) as unknown as TalkInput['request'],
    sessionId: 's',
    available: true,
    busy: false,
    approvalWaiting: false,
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
  ended: { turnId, outcome: 'done' },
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
});
