import { describe, expect, it, vi } from 'vitest';
import { DEFAULTS } from '../src/config';
import { VOICE_LIMITS } from '../src/engine/protocol';
import { toolsFor } from '../src/modes';
import { PhraseStore } from '../web/src/voice/phrases';
import { audioSink, PHRASE_MAX_MS, SpeechQueue } from '../web/src/voice/player';
import {
  ACKNOWLEDGEMENTS,
  ALL_PHRASES,
  ANY_TOOL_PHRASE,
  nextDueAt,
  PROGRESS_IDLE,
  type ProgressEvent,
  type ProgressState,
  progressStep,
  runningTools,
  THINKING_PHRASES,
  TOOL_PHRASES,
  UNSAID_TOOLS,
  WORKING_PHRASES,
} from '../web/src/voice/progress';
import { LATEST_START_MS, ProgressVoice } from '../web/src/voice/progressvoice';
import { readTalkProgress, TALK_PROGRESS_KEY } from '../web/src/voice/talkprogress';

/** How long the fake voice takes over a phrase. */
const SAID_MS = 1000;

/**
 * Plays events to the scheduler at their times and says what was heard when: each phrase ends SAID_MS after it began,
 * and a tick comes when one is due, as ProgressVoice's timer has it.
 */
function play(events: ProgressEvent[], until: number, from: ProgressState = PROGRESS_IDLE) {
  const heard: [number, string][] = [];
  let state = from;
  let ends: number | undefined;
  const step = (event: ProgressEvent, now: number) => {
    const next = progressStep(state, event);
    state = next.state;
    if (next.say !== undefined) {
      heard.push([now, next.say]);
      ends = now + SAID_MS;
    }
  };
  for (let now = 0; now <= until; now += 100) {
    if (ends === now) {
      ends = undefined;
      if (state.saying) step({ type: 'ended', now }, now);
    }
    for (const e of events) if ('now' in e && e.now === now) step(e, now);
    if ((nextDueAt(state) ?? Number.POSITIVE_INFINITY) <= now) step({ type: 'tick', now }, now);
  }
  return { heard, state };
}

const begin = (now = 0, acknowledge = true): ProgressEvent => ({ type: 'begin', acknowledge, now });
/** Tools start, and run with those of `alongside` that still do. Here a call's key is its tool's name. */
const tools = (now: number, started: string[], alongside: string[] = []): ProgressEvent => ({
  type: 'tools',
  started,
  running: new Map([...alongside, ...started].map((name) => [name, name])),
  now,
});
const tool = (now: number, ...started: string[]) => tools(now, started);
const idle = (now: number) => tools(now, []);
const pause = (now: number): ProgressEvent => ({ type: 'pause', now });

describe('when quail says what it is doing', () => {
  it('acknowledges a quick turn and says nothing more', () => {
    expect(play([begin(), pause(2000)], 60_000).heard).toEqual([[0, ACKNOWLEDGEMENTS[0]]]);
  });

  it('speaks now and then in a long thought, waiting twice as long each time up to 24 s', () => {
    const { heard } = play([begin()], 100_000);
    // Each wait is counted from the end of the phrase before: 6, 12, 24 and 24 seconds.
    expect(heard.map(([at]) => at)).toEqual([0, 7000, 20_000, 45_000, 70_000, 95_000]);
    expect(heard.slice(1).every(([, said]) => THINKING_PHRASES.includes(said))).toBe(true);
  });

  it('keeps the phrases of ten quick tools apart, and says the one that runs when the gap ends', () => {
    const names = [...TOOL_PHRASES.keys()].slice(0, 10);
    const { heard } = play([begin(0, false), ...names.map((name, i) => tool(1000 + i * 1000, name))], 12_000);
    expect(heard).toEqual([
      [1000, TOOL_PHRASES.get(names[0])],
      [6000, TOOL_PHRASES.get(names[5])],
      [11_000, TOOL_PHRASES.get(names[9])],
    ]);
  });

  it('says what a tool does that starts under the acknowledgement, 1.5 s after it', () => {
    const { heard } = play([begin(), tool(300, 'location')], 5000);
    expect(heard).toEqual([
      [0, ACKNOWLEDGEMENTS[0]],
      [2500, "I'm trying to find that place."],
    ]);
  });

  it('says nothing of a tool that has ended by the time the gap does', () => {
    expect(play([begin(), tool(300, 'location'), idle(2000)], 5000).heard).toHaveLength(1);
  });

  it('says only the newest still running of several that start in the gap, and none of the others later', () => {
    const started = [
      tool(300, 'location'),
      tools(600, ['weather'], ['location']),
      tools(900, ['web_search'], ['location', 'weather']),
      tools(1200, [], ['location', 'weather']),
    ];
    const { heard } = play([begin(), ...started], 9000);
    expect(heard.map(([, said]) => said)).toEqual([ACKNOWLEDGEMENTS[0], "I'm checking the weather."]);
  });

  it('forgets a tool that waits when the answer comes, an approval waits or Escape is pressed', () => {
    const held = [begin(), tool(300, 'location')];
    expect(play([...held, pause(2000)], 30_000).heard).toHaveLength(1);
    expect(play([...held, pause(2000), { type: 'resume', now: 2200 }], 8000).heard).toHaveLength(1);
    const silenced = progressStep(play(held, 1500).state, { type: 'silence' }).state;
    expect(play([], 60_000, silenced).heard).toEqual([]);
  });

  it('does not announce the same tool twice in a row, but does after another', () => {
    const calls = [tool(1000, 'web_search'), tool(6000, 'web_search'), tool(7000, 'fetch_url')];
    const { heard } = play([begin(0, false), ...calls, tool(12_000, 'web_search')], 13_000);
    expect(heard.map(([, said]) => said)).toEqual([
      "I'm searching the web.",
      "I'm reading a page.",
      "I'm searching the web.",
    ]);
  });

  it('speaks now and then while one tool runs long, in words that are true of any work', () => {
    const { heard } = play([begin(0, false), tool(1000, 'web_search')], 75_000);
    expect(heard.map(([at]) => at)).toEqual([1000, 8000, 21_000, 46_000, 71_000]);
    expect(heard.slice(1).every(([, said]) => WORKING_PHRASES.includes(said))).toBe(true);
    expect(WORKING_PHRASES.join(' ')).not.toMatch(/think/);
  });

  it('gives an unknown tool a neutral phrase, whatever its name', () => {
    for (const name of ['mcp__home__lights', 'constructor', ''])
      expect(play([begin(0, false), tool(0, name)], 0).heard).toEqual([[0, ANY_TOOL_PHRASE]]);
  });

  it('does not come back later to a tool whose phrase would only have repeated the last', () => {
    const { heard } = play([begin(0, false), tool(0, 'mcp_one'), tools(500, ['mcp_two'], ['mcp_one'])], 15_000);
    expect(heard.map(([, said]) => said)).toEqual([ANY_TOOL_PHRASE, WORKING_PHRASES[0]]);
  });

  it('says nothing for a tool that only puts a card in front of the owner', () => {
    expect(play([begin(0, false), tool(0, 'ask_user')], 100).heard).toEqual([]);
  });

  it('is quiet while an approval waits, and goes on with the same turn once it is answered', () => {
    const answered: ProgressEvent = { type: 'resume', now: 50_000 };
    const { heard } = play([begin(), pause(2000), tool(8000, 'web_search'), idle(9000), answered], 57_000);
    expect(heard.map(([at]) => at)).toEqual([0, 56_000]);
  });

  it('stays quiet for the rest of the turn after Escape, an approval in between included', () => {
    const { state } = play([begin()], 500);
    const silenced = progressStep(state, { type: 'silence' }).state;
    const rest: ProgressEvent[] = [tool(5000, 'web_search'), idle(6000), pause(7000), { type: 'resume', now: 9000 }];
    expect(play(rest, 90_000, silenced).heard).toEqual([]);
    expect(play([begin(1000)], 1000, silenced).heard).toHaveLength(1);
  });

  it('never says the same words back to back, from turn to turn either', () => {
    const turns = Array.from({ length: 8 }, (_, i) => [begin(i * 10_000), pause(i * 10_000 + 9000)]).flat();
    const said = play(turns, 80_000).heard.map(([, text]) => text);
    expect(said.length).toBeGreaterThan(12);
    expect(said.filter((text, i) => text === said[i - 1])).toEqual([]);
  });

  it('only reports on a turn when Talk came on in the middle of one', () => {
    expect(play([begin(0, false)], 6000).heard).toEqual([[6000, THINKING_PHRASES[0]]]);
  });
});

describe('the phrases', () => {
  it('each fit one request and end well before an answer stops waiting for them', () => {
    for (const said of ALL_PHRASES) {
      expect(said.length).toBeLessThanOrEqual(VOICE_LIMITS.speechChars);
      // The voice says about 16 characters a second, and 13 at its slowest setting.
      expect((said.length / 13) * 1000).toBeLessThan(PHRASE_MAX_MS - 2000);
      expect(said).toMatch(/^[A-Z][A-Za-z0-9' -]*\.$/);
    }
    expect(new Set(ALL_PHRASES).size).toBe(ALL_PHRASES.length);
  });

  it('cover every built-in tool a conversation can have', () => {
    const config = { ...DEFAULTS, assistant: { ...DEFAULTS.assistant, on: true } };
    const names = (['ask', 'chat', 'code', 'work'] as const).flatMap((mode) =>
      toolsFor(mode, config, true, undefined, true).map((t) => t.name),
    );
    expect(names.length).toBeGreaterThan(30);
    expect(names.filter((name) => !TOOL_PHRASES.has(name) && !UNSAID_TOOLS.has(name))).toEqual([]);
  });
});

describe('the tools that run now', () => {
  const call = (turnId: string, callId: string, state: string) => ({
    kind: 'tool',
    turnId,
    callId,
    name: 'grep',
    state,
  });

  it("are the latest turn's, so one an earlier turn left running does not count", () => {
    const blocks = [call('t1', 'a', 'running'), call('t2', 'a', 'done'), call('t2', 'b', 'running')];
    expect([...runningTools(blocks)]).toEqual([['t2:b:grep', 'grep']]);
    expect(runningTools([]).size).toBe(0);
  });
});

describe('the speech of the phrases', () => {
  const always = () => true;
  const settle = () => new Promise((r) => setTimeout(r, 0));
  /** A voice that makes each text when told to. */
  function voice() {
    const asked: string[] = [];
    const answers: (() => void)[] = [];
    const store = new PhraseStore((text) => {
      asked.push(text);
      return new Promise((resolve) => answers.push(() => resolve(new Uint8Array([text.length]))));
    });
    const answer = async () => {
      answers.shift()?.();
      await settle();
    };
    return { store, asked, answer };
  }

  it('is made one at a time, kept, and no longer made once it is not wanted', async () => {
    const { store, asked, answer } = voice();
    let listening = true;
    const warmed = store.warm(['One.', 'Two.', 'Three.'], () => listening);
    await settle();
    expect(asked).toEqual(['One.']);
    await answer();
    expect(asked).toEqual(['One.', 'Two.']);
    listening = false;
    await answer();
    await warmed;
    expect(asked).toEqual(['One.', 'Two.']);
    expect(await store.get('Two.', always)).toEqual(new Uint8Array([4]));
    expect(asked).toHaveLength(2);
  });

  it('is at hand though the voice hangs on another phrase', async () => {
    const { store, answer } = voice();
    const first = store.get('One.', always);
    await settle();
    await answer();
    await first;
    void store.get('Two.', always);
    expect(await store.get('One.', always)).toBeDefined();
  });

  it('is forgotten when another engine starts, one that was being made included', async () => {
    const { store, asked, answer } = voice();
    store.forEngine('a');
    const old = store.get('One.', always);
    await settle();
    store.forEngine('b');
    await answer();
    await old;
    void store.get('One.', always);
    await settle();
    expect(asked).toEqual(['One.', 'One.']);
  });

  it('stops at a failure without a word, and can be tried again', async () => {
    const synthesize = vi.fn(async (_: string): Promise<Uint8Array> => {
      throw new Error('No voice.');
    });
    const store = new PhraseStore(synthesize);
    await store.warm(['One.', 'Two.'], always);
    expect(synthesize).toHaveBeenCalledTimes(1);
    await store.warm(['One.'], always);
    expect(synthesize).toHaveBeenCalledTimes(2);
  });
});

describe('an answer after a phrase', () => {
  const wav = (n: number) => new Uint8Array([n]);
  const settle = () => new Promise((r) => setTimeout(r, 0));
  function speaker() {
    const log: string[] = [];
    let finish: (() => void) | undefined;
    const sink = {
      play: (bytes: Uint8Array) => {
        log.push(`play ${bytes[0]}`);
        return new Promise<void>((resolve) => {
          finish = resolve;
        });
      },
      stop: () => {
        log.push('stop');
        finish?.();
      },
    };
    const queue = new SpeechQueue(async (text) => {
      log.push(`make ${text}`);
      return wav(2);
    }, sink);
    return { queue, log, end: () => finish?.() };
  }

  it('is made meanwhile, and plays once the phrase has ended, without cutting it off', async () => {
    const { queue, log, end } = speaker();
    const phrase = queue.playPhrase(wav(1));
    const answer = queue.speak(['Answer.']);
    await settle();
    expect(log).toEqual(['play 1', 'make Answer.']);
    end();
    await settle();
    expect(log).toEqual(['play 1', 'make Answer.', 'play 2']);
    expect(await phrase).toBe('stopped');
    expect(queue.isSpeaking).toBe(true);
    end();
    expect(await answer).toBe('done');
    expect(queue.isSpeaking).toBe(false);
  });

  it('is never played when it is stopped while it waits', async () => {
    const { queue, log } = speaker();
    void queue.playPhrase(wav(1));
    const answer = queue.speak(['Answer.']);
    queue.stop();
    expect(await answer).toBe('stopped');
    expect(log).toEqual(['play 1', 'make Answer.', 'stop']);
  });

  it('with nothing to speak cuts the phrase off, as the mic opens next', async () => {
    const { queue, log } = speaker();
    void queue.playPhrase(wav(1));
    expect(await queue.speak([])).toBe('done');
    expect(log).toEqual(['play 1', 'stop']);
  });

  it('is not held back by a player that never says the phrase has ended', async () => {
    vi.useFakeTimers();
    try {
      const log: string[] = [];
      const sink = {
        play: (bytes: Uint8Array) => {
          log.push(`play ${bytes[0]}`);
          return bytes[0] === 1 ? new Promise<void>(() => {}) : Promise.resolve();
        },
        stop: () => void log.push('stop'),
      };
      const queue = new SpeechQueue(async () => wav(2), sink);
      void queue.playPhrase(wav(1));
      const answer = queue.speak(['Answer.']);
      await vi.advanceTimersByTimeAsync(PHRASE_MAX_MS);
      expect(await answer).toBe('done');
      expect(log).toEqual(['play 1', 'stop', 'play 2']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('is not cut off by a phrase', async () => {
    const { queue, log } = speaker();
    void queue.speak(['Answer.']);
    await settle();
    expect(await queue.playPhrase(wav(1))).toBe('stopped');
    expect(log).toEqual(['stop', 'make Answer.', 'play 2']);
  });
});

describe('a phrase that is still being made', () => {
  /** An acknowledgement asked for now, and whether it is still wanted. */
  function asked() {
    let wanted = () => false;
    const voice = new ProgressVoice((_, stillWanted) => {
      wanted = stillWanted;
      return new Promise(() => {});
    });
    voice.dispatch({ type: 'begin', acknowledge: true, now: Date.now() });
    return { voice, wanted: () => wanted() };
  }

  it('is not said when it comes later than 4 s after it was due', () => {
    vi.useFakeTimers();
    try {
      const { wanted } = asked();
      vi.advanceTimersByTime(LATEST_START_MS);
      expect(wanted()).toBe(true);
      vi.advanceTimersByTime(1);
      expect(wanted()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('is called off by Escape', () => {
    const { voice, wanted } = asked();
    expect(wanted()).toBe(true);
    voice.dispatch({ type: 'silence' });
    expect(wanted()).toBe(false);
  });
});

describe('the sound of the page', () => {
  it('is not even decoded when it was stopped while the page was waking its speaker', async () => {
    let awake = () => {};
    const decode = vi.fn(async () => ({}) as AudioBuffer);
    const sink = audioSink(() => ({
      resume: () =>
        new Promise<void>((resolve) => {
          awake = resolve;
        }),
      decodeAudioData: decode,
      createBufferSource: () => ({}) as AudioBufferSourceNode,
      destination: {} as AudioDestinationNode,
    }));
    const playing = sink.play(new Uint8Array([1]));
    sink.stop();
    await playing;
    awake();
    await new Promise((r) => setTimeout(r, 0));
    expect(decode).not.toHaveBeenCalled();
  });

  it('does not start when it was stopped while it was being decoded', async () => {
    let decoded: (b: AudioBuffer) => void = () => {};
    const start = vi.fn();
    const sink = audioSink(() => ({
      resume: async () => {},
      decodeAudioData: () =>
        new Promise<AudioBuffer>((resolve) => {
          decoded = resolve;
        }),
      createBufferSource: () => ({ connect: () => {}, start, stop: () => {} }) as unknown as AudioBufferSourceNode,
      destination: {} as AudioDestinationNode,
    }));
    const playing = sink.play(new Uint8Array([1]));
    await new Promise((r) => setTimeout(r, 0));
    sink.stop();
    await playing;
    decoded({} as AudioBuffer);
    await new Promise((r) => setTimeout(r, 0));
    expect(start).not.toHaveBeenCalled();
  });
});

describe('the setting for the phrases', () => {
  it('is off only when this device stored off', () => {
    const storage = (v: string | null) => ({ getItem: (k: string) => (k === TALK_PROGRESS_KEY ? v : null) });
    expect(readTalkProgress(storage('off'))).toBe(false);
    expect(readTalkProgress(storage('on'))).toBe(true);
    expect(readTalkProgress(storage(null))).toBe(true);
    expect(readTalkProgress(undefined)).toBe(true);
    expect(
      readTalkProgress({
        getItem: () => {
          throw new Error('blocked');
        },
      }),
    ).toBe(true);
  });
});
