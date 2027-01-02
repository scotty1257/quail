import { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ACKNOWLEDGEMENTS, ALL_PHRASES, THINKING_PHRASES } from '../web/src/voice/progress';
import type { Talk, TalkInput } from '../web/src/voice/useTalk';
import { installFakeWindow } from './fake-dom';

/*
 * What is heard in Talk while quail works, and above all that the mic never opens while it is: quail would take its
 * own words for the owner's. The voice, the speaker and the mic are fakes that write what happened in `log`.
 */

const fake = vi.hoisted(() => ({
  log: [] as string[],
  speech: (_: 'start' | 'end') => {},
  /** What the owner said, as it is written down. */
  words: 'find a cafe',
  finish: async (): Promise<string> => '',
  /** What is being played now, and what ends it. */
  playing: undefined as string | undefined,
  end: () => {},
  /** Mics that opened while something was being played. */
  overheard: [] as string[],
  /** Texts the voice never answers for, and ones it can't make. */
  hangs: (_: string): boolean => false,
  fails: (_: string): boolean => false,
}));
vi.mock('../web/src/voice/listen', () => ({
  listen: async (_request: unknown, on: { onSpeech: (e: 'start' | 'end') => void }) => {
    fake.log.push('mic');
    if (fake.playing) fake.overheard.push(fake.playing);
    fake.speech = on.onSpeech;
    return { finish: () => fake.finish(), cancel: async () => {} };
  },
}));
vi.mock('../web/src/voice/player', async (original) => ({
  ...(await original<object>()),
  synthesizer: () => async (text: string) => {
    fake.log.push(`make ${text}`);
    if (fake.hangs(text)) return new Promise(() => {});
    if (fake.fails(text)) throw new Error('No voice.');
    return new TextEncoder().encode(text);
  },
  audioSink: () => ({
    play: (wav: Uint8Array) => {
      const text = new TextDecoder().decode(wav);
      fake.playing = text;
      fake.log.push(`play ${text}`);
      return new Promise<void>((resolve) => {
        fake.end = () => {
          fake.playing = undefined;
          resolve();
        };
      });
    },
    stop: () => {
      if (fake.playing) fake.log.push(`cut ${fake.playing}`);
      fake.end();
    },
  }),
}));

const win = installFakeWindow();
let createRoot: typeof import('react-dom/client').createRoot;
let useTalk: typeof import('../web/src/voice/useTalk').useTalk;
let speaker: typeof import('../web/src/voice/speaker');
let setTalkProgress: typeof import('../web/src/voice/talkprogress').setTalkProgress;
beforeAll(async () => {
  ({ createRoot } = await import('react-dom/client'));
  ({ useTalk } = await import('../web/src/voice/useTalk'));
  speaker = await import('../web/src/voice/speaker');
  ({ setTalkProgress } = await import('../web/src/voice/talkprogress'));
});

let talk: Talk;
let roots: Root[] = [];
let engines = 0;
beforeEach(() => {
  vi.useFakeTimers();
  fake.finish = async () => fake.words;
  Object.assign(fake, { log: [], words: 'find a cafe', overheard: [], hangs: () => false, fails: () => false });
});
afterEach(async () => {
  for (const root of roots) await act(async () => root.unmount());
  roots = [];
  setTalkProgress(true, undefined);
  expect(fake.overheard).toEqual([]);
  expect(vi.getTimerCount()).toBe(0);
  vi.useRealTimers();
});

type Shown = Partial<Omit<TalkInput, 'request' | 'engine'>>;

function Harness(shown: Shown & { engine: string; request: TalkInput['request'] }) {
  talk = useTalk({
    sessionId: 's',
    available: true,
    busy: false,
    approvalWaiting: false,
    blocks: [],
    caughtUp: true,
    inTouch: () => true,
    onError: () => {},
    ...shown,
  });
  return null;
}

/** Talk in a conversation on an engine of its own, so no phrase is ready yet. Returns what shows it anew. */
async function mount(request = async (): Promise<object> => ({ turnId: 't1' })) {
  const root = createRoot(win.document.createElement('div') as unknown as Element);
  roots.push(root);
  const engine = `engine ${++engines}`;
  const props = { engine, request: request as unknown as TalkInput['request'] };
  const show = (shown: Shown = {}) => act(async () => root.render(createElement(Harness, { ...shown, ...props })));
  await show();
  return show;
}

const pass = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
const phraseEnds = () => act(async () => fake.end());

/** Talk on, the phrases made, and something said: quail is thinking. What came before is no longer in the log. */
async function ask() {
  await act(async () => talk.toggle());
  await pass(1);
  fake.log.length = 0;
  await act(async () => fake.speech('end'));
  await pass(1);
}

const tool = (name: string, turnId = 't1', callId = name) => ({ kind: 'tool', turnId, callId, name, state: 'running' });
const answered = (text: string, outcome: 'done' | 'interrupted' = 'done') => ({
  ended: { turnId: 't1', outcome },
  blocks: [{ kind: 'assistant', turnId: 't1', text }],
});
const isAcknowledgement = (text?: string) => ACKNOWLEDGEMENTS.includes(text ?? '');

describe('what is heard while quail works in Talk', () => {
  it('makes the phrases while it listens, and says one as soon as the words are sent', async () => {
    await mount();
    await act(async () => talk.toggle());
    await pass(1);
    expect(fake.log).toEqual(['mic', ...ALL_PHRASES.map((text) => `make ${text}`)]);
    await act(async () => fake.speech('end'));
    await pass(1);
    expect(isAcknowledgement(fake.playing)).toBe(true);
    expect(talk.phase).toBe('thinking');
    expect(talk.announcement).toBe('Quail is thinking.');
  });

  it('says nothing for an empty clip, and listens again', async () => {
    fake.words = '  ';
    await mount();
    await ask();
    expect(fake.log).toEqual(['mic']);
  });

  it('says what a tool does as it starts, then that it is still thinking', async () => {
    const show = await mount();
    await ask();
    await phraseEnds();
    await pass(4000);
    await show({ blocks: [tool('location')] });
    await pass(1);
    expect(fake.playing).toBe("I'm trying to find that place.");
    await phraseEnds();
    await show({ blocks: [{ ...tool('location'), state: 'done' }] });
    await pass(5900);
    expect(fake.playing).toBeUndefined();
    await pass(100);
    expect(THINKING_PHRASES).toContain(fake.playing);
  });

  it('says what a tool does though it started under the acknowledgement, a moment after that', async () => {
    const show = await mount();
    await ask();
    await show({ blocks: [tool('location')] });
    await phraseEnds();
    await pass(1400);
    expect(fake.playing).toBeUndefined();
    await pass(100);
    expect(fake.playing).toBe("I'm trying to find that place.");
  });

  it.each([
    { what: 'the tool has ended', shown: { blocks: [{ ...tool('location'), state: 'done' }] } },
    { what: 'an approval waits', shown: { blocks: [tool('location')], approvalWaiting: true } },
  ])('says nothing of a tool that started under the acknowledgement when $what by then', async ({ shown }) => {
    const show = await mount();
    await ask();
    await show({ blocks: [tool('location')] });
    await phraseEnds();
    await show(shown);
    await pass(3000);
    expect(fake.playing).toBeUndefined();
  });

  it('says nothing of a tool that waits its turn once Escape is pressed', async () => {
    const show = await mount();
    await ask();
    await show({ blocks: [tool('location')] });
    await act(async () => talk.interrupt());
    await pass(30_000);
    expect(fake.playing).toBeUndefined();
  });

  it('says nothing of a tool that waits its turn once the answer has come', async () => {
    const show = await mount();
    await ask();
    await show({ blocks: [tool('location')] });
    fake.log.length = 0;
    await show(answered('It is noon.'));
    await phraseEnds();
    await pass(3000);
    await phraseEnds();
    await pass(3000);
    expect(fake.log).toEqual(['make It is noon.', 'play It is noon.', 'mic']);
  });

  it('lets a phrase end before the answer, which is made meanwhile', async () => {
    const show = await mount();
    await ask();
    fake.log.length = 0;
    await show(answered('It is noon.'));
    expect(talk.phase).toBe('speaking');
    expect(fake.log).toEqual(['make It is noon.']);
    await phraseEnds();
    await pass(1);
    expect(fake.log).toEqual(['make It is noon.', 'play It is noon.']);
    await phraseEnds();
    await pass(1);
    expect(fake.log.at(-1)).toBe('mic');
  });

  it('names the site an answer cites, after the phrase it waited for', async () => {
    const show = await mount();
    await ask();
    const phrase = fake.playing;
    fake.log.length = 0;
    const { ended, blocks } = answered('It opens at nine [1].');
    const search = {
      ...tool('web_search'),
      state: 'done',
      sources: [{ title: 'Menu | Yelp', url: 'https://yelp.com/a' }],
    };
    await show({ ended, blocks: [search, ...blocks] });
    expect(fake.playing).toBe(phrase);
    await phraseEnds();
    await pass(1);
    const said = 'It opens at nine, from Yelp.';
    expect(fake.log).toEqual([`make ${said}`, `play ${said}`]);
  });

  it('speaks the answer though the voice hung on a phrase, or could not make it', async () => {
    for (const broken of ['hangs', 'fails'] as const) {
      fake[broken] = (text) => ALL_PHRASES.includes(text);
      const show = await mount();
      await ask();
      expect(fake.playing).toBeUndefined();
      await show(answered('It is noon.'));
      await pass(1);
      expect(fake.playing).toBe('It is noon.');
      await phraseEnds();
      await pass(1);
      expect(talk.phase).toBe('listening');
      await act(async () => talk.toggle());
      fake[broken] = () => false;
    }
  });

  it.each([
    { what: 'the turn ends with no answer', shown: answered('', 'interrupted'), phase: 'listening' },
    { what: 'an approval waits', shown: { approvalWaiting: true }, phase: 'paused' },
  ])('cuts the phrase off first when $what', async ({ shown, phase }) => {
    const show = await mount();
    await ask();
    const said = fake.playing;
    fake.log.length = 0;
    await show(shown);
    expect(talk.phase).toBe(phase);
    expect(fake.log[0]).toBe(`cut ${said}`);
  });

  it('cuts the phrase off when Talk is turned off, when the page is left and when the words could not be sent', async () => {
    await mount();
    await ask();
    await act(async () => talk.toggle());
    expect([talk.phase, fake.playing]).toEqual(['off', undefined]);

    await mount();
    await ask();
    expect(fake.playing).toBeDefined();
    await act(async () => roots.pop()?.unmount());
    expect(fake.playing).toBeUndefined();

    let refuse = (_: Error) => {};
    await mount(
      () =>
        new Promise((_, reject) => {
          refuse = reject;
        }),
    );
    await ask();
    expect(fake.playing).toBeDefined();
    await act(async () => refuse(new Error('Quail is stopping.')));
    expect([talk.phase, fake.playing]).toEqual(['off', undefined]);
  });

  it('says nothing more in a conversation the page has gone on from', async () => {
    const show = await mount();
    await ask();
    await phraseEnds();
    await show({ sessionId: 'another' });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('is quiet for the rest of the turn after Escape, which goes on, and still speaks the answer', async () => {
    const show = await mount();
    await ask();
    await act(async () => talk.interrupt());
    expect([talk.phase, fake.playing]).toEqual(['thinking', undefined]);
    await show({ blocks: [tool('web_search')] });
    await show({ blocks: [] });
    await pass(60_000);
    expect(fake.playing).toBeUndefined();
    await show(answered('It is noon.'));
    await pass(1);
    expect(fake.playing).toBe('It is noon.');
  });

  it('announces no tool that a replay brings', async () => {
    const show = await mount();
    await ask();
    await phraseEnds();
    await pass(4000);
    // The connection came back: the conversation is sent again, its running call with it.
    await show({ caughtUp: false, blocks: [] });
    await show({ caughtUp: true, blocks: [tool('web_search')] });
    await pass(10);
    await show({ caughtUp: true, blocks: [tool('grep', 'saved-3')] });
    await pass(10);
    expect(fake.playing).toBeUndefined();
  });

  it('says nothing over a card that already waits when Talk comes on, and goes on once it is answered', async () => {
    const show = await mount();
    await show({ busy: true, approvalWaiting: true });
    await act(async () => talk.toggle());
    await pass(60_000);
    expect([talk.phase, fake.log]).toEqual(['paused', []]);
    await show({ busy: true });
    await pass(6000);
    expect([talk.phase, fake.playing]).toEqual(['thinking', THINKING_PHRASES[0]]);
  });

  it('says nothing over a card that came while the words were written down', async () => {
    const show = await mount();
    await act(async () => talk.toggle());
    await pass(1);
    let written = (_: string) => {};
    fake.finish = () =>
      new Promise((resolve) => {
        written = resolve;
      });
    await act(async () => fake.speech('end'));
    await show({ busy: true, approvalWaiting: true });
    fake.log.length = 0;
    await act(async () => written('and a cafe'));
    await pass(60_000);
    expect([talk.phase, fake.log]).toEqual(['paused', []]);
    await show({ busy: true });
    await pass(6000);
    expect([talk.phase, fake.playing]).toEqual(['thinking', THINKING_PHRASES[0]]);
  });

  describe('when the turn it waits for is lost', () => {
    /** The connection came back, and the page was sent the conversation again. */
    const cameBack = async (show: (shown?: Shown) => Promise<void>, shown: Shown) => {
      await show({ ...shown, caughtUp: false, blocks: [] });
      await show(shown);
    };
    const saved = { ended: { turnId: 'saved-4', outcome: 'done' as const }, blocks: answered('An old answer.').blocks };

    it('listens again once the page has caught up and nothing runs', async () => {
      const show = await mount();
      await ask();
      await show({ busy: true });
      await phraseEnds();
      await cameBack(show, saved);
      await pass(5000);
      expect(talk.phase).toBe('listening');
      expect(fake.log.filter((line) => line.includes('old answer'))).toEqual([]);
    });

    it('does the same for a turn that had begun before Talk came on, and speaks no answer of a replay', async () => {
      const show = await mount();
      await show({ busy: true });
      await act(async () => talk.toggle());
      await cameBack(show, { busy: true, ...saved });
      await pass(5000);
      expect(talk.phase).toBe('thinking');
      await show(saved);
      await pass(5000);
      expect(talk.phase).toBe('listening');
      expect(fake.log.filter((line) => line.includes('old answer'))).toEqual([]);
    });

    it('waits on while the turn still runs, and speaks its answer', async () => {
      const show = await mount();
      await ask();
      await phraseEnds();
      await cameBack(show, { busy: true, blocks: [] });
      await pass(5000);
      expect(talk.phase).toBe('thinking');
      await show(answered('It is noon.'));
      expect(talk.phase).toBe('speaking');
    });

    it('does not take the moment before the turn starts for its end', async () => {
      const show = await mount();
      await ask();
      await pass(20_000);
      expect(talk.phase).toBe('thinking');
      await show({ busy: true });
      expect(talk.phase).toBe('thinking');
    });

    it('waits for the engine to say what became of the words before it gives the turn up', async () => {
      let reply = (_: object) => {};
      const show = await mount(
        () =>
          new Promise((resolve) => {
            reply = resolve;
          }),
      );
      await ask();
      await phraseEnds();
      await cameBack(show, { blocks: [] });
      await pass(5000);
      expect(talk.phase).toBe('thinking');
      await act(async () => reply({ turnId: 't1' }));
      await pass(5000);
      expect(talk.phase).toBe('listening');
    });
  });

  it('says nothing while the page is offline or catching up, and goes on after', async () => {
    const show = await mount();
    await ask();
    await phraseEnds();
    let inTouch = false;
    const shown = { busy: true, inTouch: () => inTouch };
    await show(shown);
    await pass(30_000);
    expect(fake.playing).toBeUndefined();
    inTouch = true;
    await pass(24_000);
    expect(fake.playing).toBeDefined();
  });

  it('can be quieted while a phrase plays and for 1.5 s after it, and not once it is quiet', async () => {
    await mount();
    await ask();
    expect(talk.canQuiet).toBe(true);
    await phraseEnds();
    await pass(1400);
    expect(talk.canQuiet).toBe(true);
    await pass(100);
    expect(talk.canQuiet).toBe(false);
    await pass(4500);
    expect(fake.playing).toBeDefined();
    await phraseEnds();
    await pass(1000);
    await act(async () => talk.interrupt());
    expect(talk.canQuiet).toBe(false);
    await pass(60_000);
    expect([talk.phase, fake.playing]).toEqual(['thinking', undefined]);
  });

  it('has nothing to quiet once it listens again', async () => {
    const show = await mount();
    await ask();
    await show(answered('', 'interrupted'));
    expect([talk.phase, talk.canQuiet]).toEqual(['listening', false]);
  });

  it('says no phrase into the mic of a dictation', async () => {
    await mount();
    await ask();
    await phraseEnds();
    const release = speaker.holdPhrases();
    await pass(6000);
    expect(fake.playing).toBeUndefined();
    release();
    await pass(12_000);
    expect(fake.playing).toBeDefined();
  });

  it('makes and says nothing with the switch off', async () => {
    setTalkProgress(false, undefined);
    await mount();
    await ask();
    await pass(60_000);
    expect(fake.log).toEqual([]);
    expect(fake.playing).toBeUndefined();
  });
});
