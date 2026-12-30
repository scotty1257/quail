import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { standaloneText } from '../src/agent/continuation';
import type { AgentEvent } from '../src/agent/session';
import { Watchdog } from '../src/agent/watchdog';
import { type Config, DEFAULTS } from '../src/config';
import { CUT_CALL_NOTE } from '../src/interaction/strip';
import { calibration, resetCalibrationCache } from '../src/llm/calibration';
import { chatStream, complete } from '../src/llm/client';
import { DEFAULT_PROVIDERS, setProviders } from '../src/llm/providers';
import { onTelemetry, setTelemetry, type TelemetryRecord } from '../src/telemetry';
import type { Reply } from './fake-ollama';
import { FakeOpenAI } from './fake-openai';

/** What hosted providers send besides a plain stream (#467). Every server here is a fake on port 0. */

const hosted = new FakeOpenAI('openai');
const llama = new FakeOpenAI('llama');
beforeAll(() => Promise.all([hosted.start(), llama.start()]));
afterAll(() => {
  hosted.close();
  llama.close();
});
beforeEach(() => resetCalibrationCache());
afterEach(() => {
  setProviders(DEFAULT_PROVIDERS);
  hosted.reset();
  llama.reset();
});

async function session(patch: Partial<Config> = {}, model = 'fake/m') {
  const { createSession } = await import('../src/modes');
  const config: Config = {
    ...structuredClone(DEFAULTS),
    grounding: 'off',
    checkpoints: false,
    escalateAfter: 0,
    local: { ...DEFAULTS.local, start: false },
    models: { ...DEFAULTS.models, chat: model, code: model, heavy: '', fast: model },
    ...patch,
  };
  config.providers = {
    ...config.providers,
    fake: { baseUrl: `${hosted.base}/v1`, apiKey: 'k' },
    llama: { kind: 'llama-server', baseUrl: `${llama.base}/v1` },
  };
  setProviders(config.providers);
  const s = await createSession({ config, mode: 'code', cwd: mkdtempSync(join(tmpdir(), 'quail-hosted-')), model });
  s.hostedRetryMs = 1;
  return s;
}
type TestSession = Awaited<ReturnType<typeof session>>;

async function run(s: TestSession, input = 'hi') {
  const evs: AgentEvent[] = [];
  for await (const e of s.run(input, { signal: new AbortController().signal, approve: async () => 'yes' })) evs.push(e);
  return evs;
}
const notices = (evs: AgentEvent[]) => evs.flatMap((e) => (e.type === 'notice' ? [e.text] : []));
const stored = (s: TestSession) => s.conversation.view.messages.map((m) => m.content.split('\n').at(-1));
const writeCall = (path: string): Reply => ({
  tool_calls: [{ function: { name: 'write_file', arguments: { path, content: 'hello\n' } } }],
});

describe('a provider that sends keep-alive comments', () => {
  const comments = (count: number) => ({ keepAlive: { count, everyMs: 1 } });
  const endless = comments(Number.POSITIVE_INFINITY);
  /** Move the clock on by `sec` seconds once the server has the request; the stall timer itself keeps real time. */
  const waitedFor = (sec: number) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    hosted.responder = () => {
      vi.setSystemTime(Date.now() + sec * 1000);
      return undefined;
    };
  };
  afterEach(() => {
    vi.restoreAllMocks(); // first: a spy on a fake timer would put the fake back
    vi.useRealTimers();
  });

  it('is waited for, and its answer arrives', async () => {
    const waiting = vi.spyOn(Watchdog.prototype, 'waiting');
    const s = await session();
    waitedFor(800); // the stall limit is 300 s
    hosted.script = [{ ...comments(4), content: 'worth the wait' }];
    expect(notices(await run(s))).toEqual([]);
    expect(waiting).toHaveBeenCalledTimes(4);
    expect(stored(s)).toEqual(['hi', 'worth the wait']);
  });

  it('ends the turn with what happened when nothing else comes', async () => {
    const s = await session();
    waitedFor(901);
    hosted.script = [endless, { content: 'never asked for' }];
    const evs = await run(s);
    expect(hosted.requests).toHaveLength(1);
    expect(evs.at(-1)).toEqual({
      type: 'notice',
      ends: true,
      text: 'For 900s the provider sent nothing but signals that it is still busy, so quail stopped waiting. /retry asks again. Raise watchdog.requestSec in config.toml to wait longer, or switch to another model with /model.',
    });
    expect(s.serverGaveUp).toBe(true);
    hosted.responder = undefined;
    await run(s, 'and now?');
    expect(s.serverGaveUp).toBe(false); // it is about the last turn
  });

  it('is given up at once, with no timer set in the past, when a sleep of the Mac used up the time', () => {
    vi.useFakeTimers();
    const watch = new Watchdog(300);
    vi.setSystemTime(Date.now() + 5000 * 1000);
    const timer = vi.spyOn(globalThis, 'setTimeout');
    watch.waiting();
    expect(timer.mock.calls.map(([, ms]) => ms)).toEqual([0]);
    vi.advanceTimersByTime(1);
    expect(watch).toMatchObject({ tripped: 'timeout', waitedSec: 900 });
  });

  it('is waited for by a side request too, as long and no longer', async () => {
    const s = await session();
    const recorder = { recordStandalone: vi.fn(), brokenOff: vi.fn(), trip: vi.fn() } as never;
    const source = {
      config: s.config,
      model: 'fake/m',
      recorder,
      stallSec: 300,
      carries: undefined,
      holdsMoney: false,
    };
    const ask = () => standaloneText(source, [{ role: 'user', content: 'x' }], { maxTokens: 100 });
    waitedFor(800);
    hosted.script = [{ ...comments(4), content: 'advice' }, endless];
    expect(await ask()).toBe('advice');
    waitedFor(901);
    expect(await ask()).toBeUndefined();
  });

  it.each([
    ['a hosted provider', hosted, 'fake/m', 3],
    ['a llama-server, which has no queue: one that sends no reply hangs', llama, 'llama/m', 0],
  ])('gives a sign of life when it is %s', async (_, server, model, signs) => {
    await session();
    server.script = [{ ...comments(3), content: 'ok' }];
    const types: string[] = [];
    for await (const ev of chatStream('http://127.0.0.1:1', {
      model,
      messages: [{ role: 'user', content: 'x' }],
      carries: undefined,
      holdsMoney: false,
    }))
      types.push(ev.type);
    expect(types.filter((t) => t === 'waiting')).toHaveLength(signs);
    expect(types.at(-1)).toBe('done');
  });

  it('gets three stall limits, starting over with each piece of the reply', () => {
    vi.useFakeTimers();
    const watch = new Watchdog(10);
    const waitOut = (sec: number) => {
      for (let t = 0; t < sec; t++) {
        vi.advanceTimersByTime(1000);
        watch.waiting();
      }
    };
    waitOut(25);
    watch.progress('a word');
    waitOut(29);
    expect(watch.tripped).toBeUndefined();
    vi.advanceTimersByTime(1000);
    expect(watch.tripped).toBe('timeout');
    expect(watch.waitedSec).toBe(30);
  });

  it('is stalled when even the comments stop', () => {
    vi.useFakeTimers();
    const watch = new Watchdog(10);
    vi.advanceTimersByTime(5000);
    watch.waiting();
    vi.advanceTimersByTime(10_000);
    expect(watch.tripped).toBe('timeout');
    expect(watch.waitedSec).toBeUndefined();
  });
});

describe('a reply the provider stopped', () => {
  it.each([
    ['content_filter', "fake's content filter stopped this answer, so it may be cut off."],
    ['error', 'fake stopped this answer because of an error on its side, so it may be cut off.'],
  ])('keeps the text that came before %s, says why it ends there, and can be asked for again', async (why, text) => {
    const s = await session();
    hosted.script = [{ content: 'Half an ans', doneReason: why }, { content: 'The whole answer.' }];
    const evs = await run(s);
    expect(stored(s).at(-1)).toBe('Half an ans');
    expect(evs.at(-1)).toEqual({ type: 'notice', text: `${text} /retry asks for it again.`, ends: true });
    s.cutTo(0); // what /retry does before it sends the message again
    await run(s);
    expect(stored(s)).toEqual(['hi', 'The whole answer.']);
  });

  it('is asked for again when an error came before any of it', async () => {
    const s = await session();
    hosted.script = [{ doneReason: 'error' }, { content: 'hello' }];
    const evs = await run(s);
    expect(notices(evs)).toEqual(['fake stopped the reply with an error before any text came through — trying again']);
    expect(stored(s)).toEqual(['hi', 'hello']);
  });

  const died = { streamErrorValue: { code: 502, message: 'upstream died' } };
  const halfCall = { ...writeCall('a.txt'), cutArguments: '{"path":"a.txt","content":"half"' };
  it.each<[string, Reply, string]>([
    [
      'while it was thinking',
      { thinking: 'Hm, let me see.', doneReason: 'error' },
      'fake stopped the reply with an error',
    ],
    ['in a tool call', { ...halfCall, doneReason: 'error' }, 'fake stopped the reply with an error in the middle'],
    ['in a tool call, with why', { ...halfCall, ...died, errorFinishes: true }, 'fake: upstream died'],
    ['with only an error object', { content: 'A long part', ...died }, 'fake: upstream died'],
  ])('is asked for once more, not five times: stopped %s', async (_, reply, words) => {
    const s = await session();
    hosted.responder = () => reply;
    const evs: AgentEvent[] = [];
    const turn = async () => {
      for await (const e of s.run('hi', { signal: new AbortController().signal, approve: async () => 'yes' }))
        evs.push(e);
    };
    await expect(turn()).rejects.toThrow(words);
    expect(hosted.requests).toHaveLength(2);
    expect(notices(evs)).toEqual([expect.stringMatching(/— trying again$/)]);
    expect(notices(evs)[0]).toContain(words);
    expect(() => readFileSync(join(s.cwd, 'a.txt'))).toThrow();
  });

  it('keeps the part that came when the error itself comes with the end of the reply', async () => {
    const whole = (choice: object) => ({ whole: 'json' as const, body: { choices: [choice] } });
    const message = { content: 'Half an ans' };
    const error = died.streamErrorValue;
    for (const reply of [
      { content: 'Half an ans', ...died, errorFinishes: true },
      whole({ message, finish_reason: 'error', error }),
      whole({ message, finish_reason: null, error }),
    ]) {
      const s = await session();
      hosted.reset();
      hosted.script = [reply, { content: 'never asked for' }];
      const evs = await run(s);
      expect(stored(s)).toEqual(['hi', 'Half an ans']);
      expect(evs.at(-1)).toMatchObject({ type: 'notice', text: expect.stringMatching(/^fake stopped this answer/) });
      expect(hosted.requests).toHaveLength(1);
    }
  });

  it('is told by its code when the error comes with the end and nothing came before it', async () => {
    const s = await session();
    const refused = { streamErrorValue: { code: 400, message: 'bad schema' }, errorFinishes: true };
    const busy = { streamErrorValue: { code: 429, message: 'slow down' }, errorFinishes: true };
    hosted.script = [busy, busy, { content: 'hello' }, refused, { content: 'never asked for' }];
    expect(notices(await run(s))).toEqual(Array(2).fill(expect.stringMatching(/^The provider is busy/)));
    await expect(run(s, 'again')).rejects.toThrow('fake: bad schema');
    expect(hosted.requests).toHaveLength(4);
  });

  it('names the content filter, not an empty reply, when nothing came through', async () => {
    const s = await session();
    hosted.script = [{ doneReason: 'content_filter' }, { content: 'never asked for' }];
    await expect(run(s)).rejects.toThrow(/^fake's content filter stopped the reply before any text came through/);
    expect(hosted.requests).toHaveLength(1);
  });

  it('never runs a tool call that was being written', async () => {
    const s = await session();
    hosted.script = [
      { ...writeCall('a.txt'), cutArguments: '{"path":"a.txt","content":"half"', doneReason: 'error' },
      { content: 'done' },
      { ...writeCall('b.txt'), cutArguments: '{"path":"b.txt","content":"half"', doneReason: 'content_filter' },
    ];
    await run(s);
    expect(stored(s)).toEqual(['hi', 'done']);
    await expect(run(s, 'again')).rejects.toThrow(/content filter stopped the reply in the middle of a tool call/);
    for (const name of ['a.txt', 'b.txt']) expect(() => readFileSync(join(s.cwd, name))).toThrow();
  });

  it.each(['error', 'content_filter'])(
    'never runs a call in its text either, however whole it looks: %s',
    async (why) => {
      const s = await session();
      const call = JSON.stringify({ name: 'write_file', arguments: { path: 'a.txt', content: 'hello\n' } });
      const content = `I write it.\n<tool_call>${call}</tool_call>\nThen I che`;
      hosted.script = [{ content, doneReason: why }, { content: 'never asked for' }];
      const evs = await run(s);
      expect(() => readFileSync(join(s.cwd, 'a.txt'))).toThrow();
      // The call is left out of the answer, on screen and in what is stored (#533).
      const words = 'I write it.\n\nThen I che';
      expect(s.conversation.view.messages.at(-1)?.content).toBe(`${words}\n\n${CUT_CALL_NOTE}`);
      expect(evs.flatMap((e) => (e.type === 'text' ? [e.text] : [])).join('')).toBe(words);
      expect(evs.at(-1)).toMatchObject({ type: 'notice', ends: true });
      expect(hosted.requests).toHaveLength(1);
    },
  );

  it('says that it was stopped when it was nothing but a call in its text', async () => {
    const s = await session();
    const content = '<tool_call>{"name": "write_file", "arguments": {"path": "a.txt", "content": "hel';
    hosted.script = [{ content, doneReason: 'content_filter' }, { content: 'never asked for' }];
    expect(notices(await run(s))).toEqual([expect.stringContaining('content filter stopped this answer')]);
    expect(s.conversation.view.messages.at(-1)?.content).toBe(CUT_CALL_NOTE);
    expect(hosted.requests).toHaveLength(1);
  });

  it('is not sent back for a call that the model may only have thought of: the owner is told that it was stopped', async () => {
    const s = await session();
    const call = JSON.stringify({ name: 'write_file', arguments: { path: 'a.txt', content: 'hello\n' } });
    const content = `<tool_call>${call}</tool_call>\nThat shows how </think> is handled, and`;
    hosted.script = [{ content, doneReason: 'content_filter' }, { content: 'never asked for' }];
    expect(notices(await run(s))).toEqual([expect.stringContaining('content filter stopped this answer')]);
    expect(s.conversation.view.messages.at(-1)).toMatchObject({ role: 'assistant', content });
    expect(hosted.requests).toHaveLength(1);
  });

  it.each(['length', 'error', 'content_filter'])('is no answer to a background job: %s', async (doneReason) => {
    await session();
    const ask = () =>
      complete('', {
        model: 'fake/m',
        messages: [{ role: 'user', content: 'hi' }],
        carries: undefined,
        holdsMoney: false,
      });
    hosted.script = [{ content: 'rm -rf build', doneReason }, { content: 'rm -rf build/tmp' }];
    expect(await ask()).toBe('');
    expect(await ask()).toBe('rm -rf build/tmp');
  });

  it('is no answer to a side request: half a summary is not stored', async () => {
    const s = await session();
    const recorder = { recordStandalone: vi.fn(), brokenOff: vi.fn(), trip: vi.fn() } as never;
    hosted.script = [{ content: 'Half a sum', doneReason: 'content_filter' }];
    const source = { config: s.config, model: 'fake/m', recorder, stallSec: 30, carries: undefined, holdsMoney: false };
    expect(await standaloneText(source, [{ role: 'user', content: 'x' }], { maxTokens: 100 })).toBeUndefined();
  });
});

describe('an error inside the stream', () => {
  it.each([400, '400', 402])('with code %j ends the turn at once, in the words of the provider', async (code) => {
    const s = await session();
    hosted.script = [{ streamErrorValue: { code, message: 'invalid request: bad schema' } }, { content: 'never' }];
    await expect(run(s)).rejects.toThrow('fake: invalid request: bad schema');
    expect(hosted.requests).toHaveLength(1);
  });

  it.each([429, 502, undefined, 'server_overloaded'])('with code %j is asked again', async (code) => {
    const s = await session();
    hosted.script = [{ streamErrorValue: { code, message: 'come back later' } }, { content: 'hello' }];
    await run(s);
    expect(stored(s)).toEqual(['hi', 'hello']);
  });
});

describe('a server that ignores stream: true', () => {
  it.each(['json', 'event'] as const)('has its reply read, sent as one %s', async (whole) => {
    const s = await session();
    hosted.script = [{ whole, content: 'the whole reply', promptTokens: 1234, decodeTokens: 56 }];
    const evs = await run(s);
    expect(evs.flatMap((e) => (e.type === 'text' ? [e.text] : []))).toEqual(['the whole reply']);
    expect(stored(s)).toEqual(['hi', 'the whole reply']);
    expect(notices(evs)).toEqual([]);
    expect(s.lastPromptTokens).toBe(1290);
  });

  it.each(['json', 'event'] as const)('has its tool calls run, sent as one %s', async (whole) => {
    const s = await session();
    const calls = [writeCall('a.txt'), writeCall('b.txt')].flatMap((r) => r.tool_calls!);
    hosted.script = [
      { whole, tool_calls: calls },
      { whole, content: 'done' },
    ];
    await run(s);
    for (const name of ['a.txt', 'b.txt']) expect(readFileSync(join(s.cwd, name), 'utf8')).toBe('hello\n');
    expect(stored(s).at(-1)).toBe('done');
  });

  it('has it read behind keep-alive comments too', async () => {
    const s = await session();
    hosted.script = [{ whole: 'json', content: 'the whole reply', keepAlive: { count: 3, everyMs: 1 } }];
    await run(s);
    expect(stored(s)).toEqual(['hi', 'the whole reply']);
  });

  it('has every piece read when it streams them as messages', async () => {
    const s = await session();
    hosted.script = [{ whole: 'pieces', content: 'one two two three' }];
    await run(s);
    expect(stored(s)).toEqual(['hi', 'one two two three']);
  });

  it('is not read twice when the whole message follows the stream', async () => {
    const s = await session();
    hosted.script = [{ whole: 'after', content: 'one two three' }];
    await run(s);
    expect(stored(s)).toEqual(['hi', 'one two three']);
  });

  it('has its error read', async () => {
    const s = await session();
    hosted.script = [{ whole: 'json', streamErrorValue: { code: 400, message: 'no such model' } }];
    await expect(run(s)).rejects.toThrow('fake: no such model');
    expect(hosted.requests).toHaveLength(1);
  });

  it('is not taken to have answered when its JSON is no reply', async () => {
    const s = await session();
    hosted.responder = () => ({ whole: 'json', body: { detail: 'Log in first' } });
    await expect(run(s)).rejects.toThrow(/stream ended before the reply finished/);
  });

  it('is cut off when its reply ended for length', async () => {
    const s = await session();
    hosted.script = [{ whole: 'json', content: 'and then', doneReason: 'length' }];
    expect(notices(await run(s))[0]).toMatch(/^The answer stopped at/);
  });
});

describe('the notice that a switch of thinking re-read the conversation', () => {
  const big = Array.from({ length: 300 }, (_, i) => `line ${i}: lorem ipsum dolor sit amet`).join('\n');

  /** A turn in which thinking is switched off after a big file was read, and the telemetry of its last request. */
  async function switched(cachedCount: FakeOpenAI['cachedCount']) {
    const records: TelemetryRecord[] = [];
    setTelemetry(true);
    const off = onTelemetry((r) => records.push(r));
    const s = await session({ context: { default: 32768 } });
    s.think = true;
    writeFileSync(join(s.cwd, 'big.txt'), big);
    hosted.cachedCount = cachedCount;
    const read = (path: string): Reply => ({ tool_calls: [{ function: { name: 'read_file', arguments: { path } } }] });
    hosted.script = [read('big.txt'), read('missing.txt'), { content: 'done' }];
    try {
      const evs = await run(s, 'read big.txt');
      return { reread: notices(evs).filter((t) => /re-read the whole/.test(t)), last: records.at(-1)! };
    } finally {
      off();
      setTelemetry(false);
    }
  }

  it('is not shown when the provider says nothing about its cache', async () => {
    const { reread, last } = await switched(() => undefined);
    expect(reread).toEqual([]);
    expect(last.fullReprocess).toBeUndefined();
    expect(calibration('fake/m').thinkToggle).toBeUndefined();
  });

  it('is shown when the provider counts nothing as cached', async () => {
    const { reread, last } = await switched(() => 0);
    expect(reread).toHaveLength(1);
    expect(last.fullReprocess).toBe(true);
  });
});
