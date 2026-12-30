import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent } from '../src/agent/events';
import { shownReading } from '../src/agent/reading';
import { type Config, DEFAULTS } from '../src/config';
import { replayFrames } from '../src/interaction/replay';
import { INTERRUPTED_NOTE } from '../src/interaction/strip';
import type { BackendError, BackendEvent } from '../src/llm/backend';
import { backendFor, complete, type StreamEvent } from '../src/llm/client';
import { DEFAULT_PROVIDERS, setProviders } from '../src/llm/providers';
import type { Reply } from './fake-ollama';
import { FakeOpenAI } from './fake-openai';
import { tempDir } from './helpers';

/*
 * llama-server says how far it has read a prompt before its first token. quail shows that once a read has taken two
 * seconds, and nothing else may take it for the start of a reply: not the time to the first token, not the watchdog,
 * not what a failure means.
 */

const llama = new FakeOpenAI('llama');
const hosted = new FakeOpenAI('openai');
beforeAll(async () => {
  await Promise.all([llama.start(), hosted.start()]);
});
afterAll(() => {
  llama.close();
  hosted.close();
  setProviders(DEFAULT_PROVIDERS);
});
beforeEach(() => {
  llama.reset();
  hosted.reset();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const report = (processed: number, total = 6000) => ({ total, cache: 0, processed, time_ms: 1 });
const reading = (processed: number, total = 6000) => ({ type: 'reading' as const, processed, total });

const providers = (body?: Record<string, unknown>) =>
  ({
    ...DEFAULTS.providers,
    fake: { kind: 'llama-server', baseUrl: `${llama.base}/v1`, ...(body ? { body } : {}) },
    hosted: { kind: 'openai', baseUrl: `${hosted.base}/v1` },
  }) as Config['providers'];

/** One request to `model`, to its end: what the backend said, and the error when it failed. */
async function ask(
  model = 'fake/m',
  body?: Record<string, unknown>,
): Promise<{ events: BackendEvent[]; error?: BackendError }> {
  setProviders(providers(body));
  const { backend, id } = backendFor('', model);
  const events: BackendEvent[] = [];
  try {
    for await (const ev of backend.chat({ model: id, messages: [{ role: 'user', content: 'x' }] })) events.push(ev);
    return { events };
  } catch (error) {
    return { events, error: error as BackendError };
  }
}

describe('what a server says of its reading', () => {
  it('is asked of a llama-server, and of no other', async () => {
    await ask();
    await ask('hosted/m');
    expect(llama.requests[0]).toMatchObject({ return_progress: true });
    expect(hosted.requests[0]).not.toHaveProperty('return_progress');
  });

  it('is left to what the owner set for the provider: off, the field is not sent at all', async () => {
    llama.script = [{ reading: { reports: [report(0)] }, content: 'hi' }];
    const { events } = await ask('fake/m', { return_progress: false, top_k: 7 });
    expect(llama.requests[0]).toMatchObject({ top_k: 7 });
    expect(llama.requests[0]).not.toHaveProperty('return_progress');
    expect(events.map((e) => e.type)).toEqual(['text', 'done']);
  });

  it('comes before the reply, and is not its first token', async () => {
    llama.script = [{ reading: { reports: [report(0), report(2049), report(6000)], everyMs: 60 }, content: 'hi' }];
    const { events } = await ask();
    expect(events.slice(0, 4)).toEqual([reading(0), reading(2049), reading(6000), { type: 'text', text: 'hi' }]);
    const done = events.at(-1);
    if (done?.type !== 'done') throw new Error('no reply');
    expect(done.content).toBe('hi');
    expect(done.metrics.ttftMs).toBeGreaterThanOrEqual(150);
  });

  it('is nothing from a server that ignores the switch', async () => {
    llama.script = [{ content: 'hi' }];
    expect((await ask()).events.map((e) => e.type)).toEqual(['text', 'done']);
  });

  it('is left out when it cannot be true, and never passes the end', async () => {
    const wrong = [
      null,
      7,
      'half',
      [],
      {},
      { total: 6000 },
      { processed: 10 },
      report(0, 0),
      report(5, 0),
      report(-1),
      report(1.5),
      report(10, -6000),
      { total: '6000', processed: '10' },
      { total: 2 ** 60, processed: 10 },
    ];
    llama.script = [{ reading: { reports: [...wrong, report(7000)] }, content: 'hi' }];
    const { events, error } = await ask();
    expect(error).toBeUndefined();
    expect(events.filter((e) => e.type === 'reading')).toEqual([reading(6000)]);
    expect(events.at(-1)).toMatchObject({ type: 'done', content: 'hi' });
  });

  it('leaves a lost connection what it was: a reply cut off, which is asked for again', async () => {
    const reports = [report(0), report(2049)];
    llama.script = [{ reading: { reports: [], ends: 'drop' } }, { reading: { reports, ends: 'drop' } }];
    const silent = (await ask()).error;
    const { events, error } = await ask();
    expect(events).toEqual([reading(0), reading(2049)]);
    expect({ kind: error?.kind, message: error?.message }).toEqual({ kind: silent?.kind, message: silent?.message });
    expect(error?.kind).toBe('truncated');
  });

  it('leaves an error in its place the answer to the request', async () => {
    llama.script = [{ reading: { reports: [report(0)] }, streamErrorValue: { code: 500, message: 'out of memory' } }];
    expect((await ask()).error).toMatchObject({ kind: 'server', status: 500, message: 'fake: out of memory' });
  });

  it('is nothing to a background job', async () => {
    setProviders(providers());
    llama.script = [{ reading: { reports: [report(0), report(6000)] }, content: 'A title' }];
    expect(
      await complete('', {
        model: 'fake/m',
        messages: [{ role: 'user', content: 'x' }],
        carries: undefined,
        holdsMoney: false,
      }),
    ).toBe('A title');
  });
});

describe('when a read is shown', () => {
  /** What of a stream that sends each event at its time comes through, and when, in ms since it began. */
  async function shown(sent: [at: number, ev: StreamEvent | Error][]): Promise<[number, unknown][]> {
    vi.useFakeTimers();
    const began = performance.now();
    const now = () => Math.round(performance.now() - began);
    async function* stream(): AsyncGenerator<StreamEvent> {
      for (const [at, ev] of sent) {
        await new Promise((ok) => setTimeout(ok, at - now()));
        if (ev instanceof Error) throw ev;
        yield ev;
      }
    }
    const seen: [number, unknown][] = [];
    const all = (async () => {
      try {
        for await (const ev of shownReading(stream())) seen.push([now(), ev]);
      } catch (e) {
        seen.push([now(), e]);
      }
    })();
    await vi.runAllTimersAsync();
    await all;
    return seen;
  }
  const word: StreamEvent = { type: 'text', text: 'hi' };

  it('is once it has taken two seconds, also between two reports, and then at each one', async () => {
    const sent: [number, StreamEvent][] = [
      [0, reading(100)],
      [1900, reading(2100)],
      [3800, reading(4100)],
      [5700, reading(6000)],
      [5750, word],
    ];
    expect(await shown(sent)).toEqual([[2000, reading(2100)], ...sent.slice(2)]);
  });

  it('is measured from when the read began, not from when the request went out', async () => {
    const sent: [number, StreamEvent][] = [
      [9000, reading(0)],
      [10_500, reading(2000)],
      [12_000, word],
    ];
    expect(await shown(sent)).toEqual([
      [11_000, reading(2000)],
      [12_000, word],
    ]);
  });

  it('is never for a read that ended in time, however long the first word takes after it', async () => {
    const quick: [number, StreamEvent][] = [
      [0, reading(100)],
      [1000, reading(4000)],
      [1900, reading(6000)],
      [9000, word],
    ];
    expect(await shown(quick)).toEqual([[9000, word]]);
  });

  it('is not for one that is about to end by its pace: a bar that flashes by helps nobody', async () => {
    const steps = [0, 500, 1000, 1500, 2000].map((at): [number, StreamEvent] => [
      at,
      reading((at / 2050) * 6150, 6150),
    ]);
    expect(await shown([...steps, [2050, reading(6150, 6150)], [2060, word]])).toEqual([[2060, word]]);
    // One batch before the two seconds, and the rest of it soon after.
    const batch: [number, StreamEvent][] = [
      [0, reading(0)],
      [1930, reading(4096)],
      [2830, reading(6000)],
      [2840, word],
    ];
    expect(await shown(batch)).toEqual([[2840, word]]);
  });

  it('is when at least a second is left by its pace, and stays up to the end', async () => {
    const steps = [0, 1000, 2000, 3000, 3300].map((at): [number, StreamEvent] => [
      at,
      reading((at / 3300) * 6600, 6600),
    ]);
    expect(await shown([...steps, [3310, word]])).toEqual([...steps.slice(2), [3310, word]]);
  });

  it('is when a read slows down, at the report that says so, or once it is a second late', async () => {
    const slower: [number, StreamEvent][] = [
      [0, reading(0)],
      [1800, reading(5000)],
      [6000, reading(5200)],
      [9000, word],
    ];
    // By its pace it ends at 2160 ms.
    expect(await shown(slower)).toEqual([
      [3160, reading(5000)],
      [6000, reading(5200)],
      [9000, word],
    ]);
    const told: [number, StreamEvent][] = [
      [0, reading(0)],
      [1800, reading(4000)],
      [3500, reading(4300)],
      [9000, word],
    ];
    // At first it ends at 2700 ms, and then not before 4884.
    expect(await shown(told)).toEqual([
      [3500, reading(4300)],
      [9000, word],
    ]);
  });

  it('is waited for in no negative time, of which Node warns in the middle of the terminal', async () => {
    const timers = vi.spyOn(globalThis, 'setTimeout');
    const clock = vi.spyOn(performance, 'now');
    // The clock passes the two seconds between one look at it and the next, wherever that is.
    for (const looks of [1, 2, 3]) {
      let looked = 0;
      clock.mockImplementation(() => (looked++ < looks ? 0 : 5000));
      async function* stream(): AsyncGenerator<StreamEvent> {
        yield reading(0);
        await new Promise((ok) => setImmediate(ok));
        yield word;
      }
      for await (const _ of shownReading(stream()));
    }
    const waits = timers.mock.calls.map(([, ms]) => ms ?? 0);
    expect(waits.length).toBeGreaterThan(0);
    expect(Math.min(...waits)).toBeGreaterThanOrEqual(0);
  });

  it('never goes back, says nothing twice, and does not flood who draws it', async () => {
    const sent: [number, StreamEvent][] = [
      [0, reading(0)],
      [2500, reading(3000)],
      [3000, reading(2000)],
      [3500, reading(3000)],
      [4000, reading(4000)],
      ...Array.from({ length: 1000 }, (_, i): [number, StreamEvent] => [5000 + i, reading(4001 + i)]),
      [7000, word],
    ];
    const seen = await shown(sent);
    const counts = seen.flatMap(([, ev]) =>
      (ev as StreamEvent).type === 'reading' ? [(ev as StreamEvent & { processed: number }).processed] : [],
    );
    expect(counts.slice(0, 3)).toEqual([0, 3000, 4000]);
    expect(counts).toEqual([...counts].sort((a, b) => a - b));
    expect(new Set(counts).size).toBe(counts.length);
    expect(counts.length).toBeLessThan(20);
    expect(counts.at(-1)).toBe(5000);
  });

  it('ends with a stream that fails', async () => {
    const stopped = new Error('Interrupted');
    expect(
      await shown([
        [0, reading(0)],
        [2500, reading(3000)],
        [2600, stopped],
      ]),
    ).toEqual([
      [2000, reading(0)],
      [2500, reading(3000)],
      [2600, stopped],
    ]);
  });

  it('lets a reader who leaves in the middle go at once, and ends the request behind it', async () => {
    let ended = false;
    async function* stream(): AsyncGenerator<StreamEvent> {
      try {
        yield reading(0);
        yield word;
        yield word;
      } finally {
        ended = true;
      }
    }
    for await (const ev of shownReading(stream())) if (ev.type === 'text') break;
    expect(ended).toBe(true);
  });
});

describe('a turn whose model reads for long', () => {
  async function session(patch: Partial<Config> = {}, mode: 'code' | 'chat' = 'code') {
    const { createSession } = await import('../src/modes');
    const config: Config = {
      ...structuredClone(DEFAULTS),
      grounding: 'off',
      checkpoints: false,
      escalateAfter: 0,
      local: { ...DEFAULTS.local, start: false },
      models: { ...DEFAULTS.models, code: 'fake/m', chat: 'fake/m', heavy: '', fast: 'fake/m' },
      ...patch,
      providers: providers(),
    };
    setProviders(config.providers);
    return createSession({ config, mode, cwd: tempDir('slow-prompt'), model: 'fake/m' });
  }
  /** Runs quail's clock fast, so that a read whose reports are 40 ms apart takes seconds. */
  function hurry() {
    const real = performance.now.bind(performance);
    vi.spyOn(performance, 'now').mockImplementation(() => real() * 100);
  }
  async function run(
    s: Awaited<ReturnType<typeof session>>,
    see: (ev: AgentEvent) => void = () => {},
    stop = new AbortController(),
  ) {
    const events: AgentEvent[] = [];
    let error: Error | undefined;
    try {
      for await (const ev of s.run('look', { signal: stop.signal, approve: async () => 'yes' })) {
        events.push(ev);
        see(ev);
      }
    } catch (e) {
      error = e as Error;
    }
    return { events, error };
  }
  /** The turn's events that say where its requests stand: a read by how far it has come. */
  const course = (events: AgentEvent[]) =>
    events.flatMap((e): (string | number)[] =>
      e.type === 'reading'
        ? [e.processed]
        : ['request', 'text', 'notice', 'tool_start'].includes(e.type)
          ? [e.type]
          : [],
    );
  const long = (from: number, ends?: 'hang' | 'drop'): Reply['reading'] => ({
    reports: [report(from), report(from + 2000), report(6000)],
    everyMs: 40,
    ends,
  });
  const readFile = { function: { name: 'read_file', arguments: { path: 'a.txt' } } };

  it('says so after its request, and each request of the turn starts afresh', async () => {
    hurry();
    llama.script = [
      { reading: long(0), tool_calls: [readFile] },
      { reading: long(3000), content: 'Done.' },
    ];
    const { events } = await run(await session());
    expect(course(events)).toEqual(['request', 2000, 6000, 'tool_start', 'request', 5000, 6000, 'text']);
    expect(events.find((e) => e.type === 'reading')).toEqual(reading(2000));
  });

  it('keeps nothing of it: not in the conversation, not in its replay', async () => {
    hurry();
    llama.script = [{ reading: long(0), content: 'Done.' }];
    const s = await session();
    expect((await run(s)).events.some((e) => e.type === 'reading')).toBe(true);
    const { messages, numbering } = s.conversation.view;
    expect(JSON.stringify(messages)).not.toMatch(/reading|processed/);
    expect(JSON.stringify(replayFrames(messages, s.tools, numbering.turns))).not.toMatch(/reading|processed/);
  });

  it('stops in the middle of it as in any wait', async () => {
    hurry();
    llama.script = [{ reading: long(0, 'hang') }];
    const s = await session();
    const stop = new AbortController();
    const { events, error } = await run(s, (ev) => ev.type === 'reading' && stop.abort(), stop);
    expect(error?.name).toBe('AbortError');
    expect(course(events)).toEqual(['request', 2000]);
    expect(s.conversation.view.messages.at(-1)).toMatchObject({ role: 'assistant', content: INTERRUPTED_NOTE });
  });

  it('ends with the error that comes in the middle of it', async () => {
    hurry();
    llama.script = [{ reading: long(0), streamErrorValue: { code: 400, message: 'that is no prompt' } }];
    const { events, error } = await run(await session());
    expect(error?.message).toContain('that is no prompt');
    expect(course(events)).toEqual(['request', 2000, 6000]);
  });

  it('reads again from the start when the request is retried', async () => {
    hurry();
    llama.script = [
      { reading: long(3000), truncate: true },
      { reading: long(0), content: 'Done.' },
    ];
    const { events } = await run(await session());
    expect(course(events)).toEqual(['request', 5000, 6000, 'notice', 'request', 2000, 6000, 'text']);
  });

  it('asks again when the connection is lost in the middle of it, once', async () => {
    hurry();
    llama.script = [{ reading: long(0, 'drop') }, { content: 'Done.' }];
    const s = await session();
    const { events, error } = await run(s);
    expect(error).toBeUndefined();
    expect(course(events)).toEqual(['request', 2000, 6000, 'notice', 'request', 'text']);
    expect(events.find((e) => e.type === 'notice')).toMatchObject({
      text: 'The reply was cut off — trying again',
      discard: true,
    });
    expect(s.conversation.view.messages.at(-1)).toMatchObject({ role: 'assistant', content: 'Done.' });
  });

  it('shows nothing of what a subagent reads', async () => {
    hurry();
    llama.responder = (body) => {
      const said = JSON.stringify(body.messages);
      if (said.includes('Look for it') && !said.includes('"task"')) return { reading: long(0), content: 'Found it.' };
      return undefined;
    };
    const task = { function: { name: 'task', arguments: { task: 'Look for it', agent: 'explore' } } };
    llama.script = [{ tool_calls: [task] }, { content: 'Done.' }];
    const { events } = await run(await session());
    expect(events.some((e) => e.type === 'tool_end' && e.name === 'task')).toBe(true);
    expect(llama.requests.length).toBeGreaterThan(2);
    expect(events.filter((e) => e.type === 'reading')).toEqual([]);
  });

  it('is still given up as stalled when no token comes in time', async () => {
    const reports = Array.from({ length: 40 }, (_, i) => report(i * 100));
    llama.script = [{ reading: { reports, everyMs: 20 } }, { content: 'Done.' }];
    const s = await session({ watchdog: { ...DEFAULTS.watchdog, requestSec: 0.3 } });
    const { events } = await run(s);
    expect(events).toContainEqual(expect.objectContaining({ type: 'notice', text: expect.stringMatching(/stalled/) }));
  });
});
