import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { AgentEvent } from '../src/agent/session';
import { type Config, DEFAULTS } from '../src/config';
import { DEFAULT_PROVIDERS, setProviders } from '../src/llm/providers';
import { FakeOpenAI } from './fake-openai';

/**
 * A hosted provider that answers 429 (rate limit) or a 5xx is often fine a few seconds later. A whole turn ending on
 * one such answer was the most common failure on OpenRouter; the step is now tried again a few times, each wait
 * longer than the last. A dropped connection ("Can't reach openrouter") is treated the same way.
 */
const hosted = new FakeOpenAI('openai');
beforeAll(() => hosted.start());
afterAll(() => hosted.close());
afterEach(() => {
  setProviders(DEFAULT_PROVIDERS);
  hosted.reset();
});

async function session(mode: 'chat' | 'code' = 'chat') {
  const { createSession } = await import('../src/modes');
  const config: Config = { ...structuredClone(DEFAULTS), grounding: 'off', checkpoints: false };
  config.providers = { ...config.providers, fake: { baseUrl: `${hosted.base}/v1`, apiKey: 'k' } };
  setProviders(config.providers);
  const s = await createSession({
    config,
    mode,
    cwd: mkdtempSync(join(tmpdir(), 'quail-proj-')),
    model: 'fake/m',
  });
  s.hostedRetryMs = 10;
  return s;
}

async function run(s: Awaited<ReturnType<typeof session>>, input: string) {
  const evs: AgentEvent[] = [];
  for await (const e of s.run(input, { signal: new AbortController().signal, approve: async () => 'yes' })) evs.push(e);
  return evs;
}

describe('a hosted provider that is busy', () => {
  it('is asked once more after a 429, with a notice', async () => {
    const s = await session();
    hosted.script = [{ error: { status: 429, message: 'slow down' } }, { content: 'hello' }];
    const evs = await run(s, 'hi');
    expect(hosted.requests).toHaveLength(2);
    expect(evs.some((e) => e.type === 'notice' && /busy.*trying again/i.test(e.text))).toBe(true);
    expect(s.conversation.view.messages.at(-1)).toMatchObject({ role: 'assistant', content: 'hello' });
  });

  it('is asked again after each 503, waiting longer each time, and ends the turn with why once the tries run out', async () => {
    const s = await session();
    hosted.script = Array.from({ length: 6 }, (_, i) => ({ error: { status: 503, message: `overloaded ${i}` } }));
    const evs: AgentEvent[] = [];
    const turn = (async () => {
      for await (const e of s.run('hi', { signal: new AbortController().signal, approve: async () => 'yes' }))
        evs.push(e);
    })();
    await expect(turn).rejects.toThrow(/overloaded 4/);
    expect(hosted.requests).toHaveLength(5);
    const waits = evs.flatMap((e) => (e.type === 'notice' ? [e.text] : []));
    expect(waits).toHaveLength(4);
    expect(waits[3]).toMatch(/4 of 4/);
  });

  it('is asked again when the connection drops before it answers', async () => {
    const s = await session();
    hosted.script = [{ dropConnection: true }, { dropConnection: true }, { content: 'hello' }];
    await run(s, 'hi');
    expect(hosted.requests).toHaveLength(3);
    expect(s.conversation.view.messages.at(-1)).toMatchObject({ role: 'assistant', content: 'hello' });
  });

  it("says it can't reach the provider only once four attempts have failed", async () => {
    const s = await session();
    hosted.script = [...Array.from({ length: 4 }, () => ({ dropConnection: true })), { content: 'hello' }];
    const evs = await run(s, 'hi');
    const notices = evs.flatMap((e) => (e.type === 'notice' ? [e.text] : []));
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatch(/can't reach.*trying again.*4 of 4/i);
    expect(s.conversation.view.messages.at(-1)).toMatchObject({ role: 'assistant', content: 'hello' });
  });

  // Each kind of retry has a limit of its own, and the model took no step meanwhile.
  it('takes none of the steps a turn may have', async () => {
    const s = await session();
    s.config = { ...s.config, maxSteps: 1 };
    hosted.script = [
      { error: { status: 429, message: 'slow down' } },
      { dropConnection: true },
      { content: 'hel', truncate: true },
      { content: 'hello' },
    ];
    const evs = await run(s, 'hi');
    expect(hosted.requests).toHaveLength(4);
    expect(evs.some((e) => e.type === 'notice' && e.ends)).toBe(false);
    expect(s.conversation.view.messages.at(-1)).toMatchObject({ role: 'assistant', content: 'hello' });
  });

  it('stays quiet about a connection that drops fewer than four times', async () => {
    const s = await session();
    hosted.script = [
      { dropConnection: true },
      { dropConnection: true },
      { dropConnection: true },
      { content: 'hello' },
    ];
    const evs = await run(s, 'hi');
    expect(evs.some((e) => e.type === 'notice')).toBe(false);
    expect(s.conversation.view.messages.at(-1)).toMatchObject({ role: 'assistant', content: 'hello' });
  });

  describe('that says how long to wait (Retry-After)', () => {
    const noticesOf = (evs: AgentEvent[]) => evs.flatMap((e) => (e.type === 'notice' ? [e.text] : []));

    it('is asked again after that long, not sooner', async () => {
      const s = await session();
      hosted.script = [{ error: { status: 429, message: 'slow down', retryAfter: '0.4' } }, { content: 'hello' }];
      const started = Date.now();
      await run(s, 'hi');
      expect(Date.now() - started).toBeGreaterThanOrEqual(400);
      expect(hosted.requests).toHaveLength(2);
      expect(s.conversation.view.messages.at(-1)).toMatchObject({ role: 'assistant', content: 'hello' });
    });

    it('says how long it waits, and Stop ends the wait at once', async () => {
      const s = await session();
      hosted.script = [{ error: { status: 429, message: 'slow down', retryAfter: '60' } }, { content: 'never' }];
      const stop = new AbortController();
      const evs: AgentEvent[] = [];
      const started = Date.now();
      const turn = (async () => {
        for await (const e of s.run('hi', { signal: stop.signal, approve: async () => 'yes' })) {
          evs.push(e);
          if (e.type === 'notice') setTimeout(() => stop.abort(), 20);
        }
      })();
      await turn.catch(() => {});
      expect(noticesOf(evs)).toEqual(['The provider is busy — trying again in 60s (1 of 4)']);
      expect(Date.now() - started).toBeLessThan(10_000);
      expect(hosted.requests).toHaveLength(1);
    });

    it('is not waited for when that is an hour: the turn ends and says so', async () => {
      const s = await session();
      hosted.script = [{ error: { status: 429, message: 'daily limit', retryAfter: '3600' } }, { content: 'never' }];
      await expect(run(s, 'hi')).rejects.toThrow(
        "fake is rate-limiting requests (429): daily limit. Try again in 1 hour, or check your plan's limits.",
      );
      expect(hosted.requests).toHaveLength(1);
    });

    it.each([
      ['5400', '1 hour 30 minutes'],
      ['3601', '1 hour 1 minute'],
      ['3599', '1 hour'],
      ['7200', '2 hours'],
      ['600', '10 minutes'],
    ])('says a wait of %s seconds as it is: %s', async (retryAfter, words) => {
      const s = await session();
      hosted.script = [{ error: { status: 429, message: 'daily limit', retryAfter } }];
      await expect(run(s, 'hi')).rejects.toThrow(`Try again in ${words}, or`);
    });

    it.each(['9'.repeat(400), '99999999999', 'Fri, 31 Dec 9999 23:59:59 GMT'])(
      'does not believe a wait of months or for ever, and asks again as without one: %s',
      async (retryAfter) => {
        const s = await session();
        const refusal = { error: { status: 429, message: 'slow down', retryAfter } };
        hosted.script = [refusal, { content: 'hello' }];
        const evs = await run(s, 'hi');
        expect(noticesOf(evs)).toEqual(['The provider is busy — trying again in 0s (1 of 4)']);
        hosted.responder = () => refusal;
        await expect(run(s, 'again')).rejects.toThrow('Wait a moment, or');
      },
    );

    it('does not run the tool calls of the step before again', async () => {
      const s = await session('code');
      writeFileSync(join(s.cwd, 'a.txt'), 'hello');
      hosted.script = [
        { tool_calls: [{ function: { name: 'read_file', arguments: { path: 'a.txt' } } }] },
        { error: { status: 429, message: 'slow down', retryAfter: '0.1' } },
        { content: 'read it' },
      ];
      const evs = await run(s, 'read a.txt');
      expect(evs.filter((e) => e.type === 'tool_start')).toHaveLength(1);
      expect(hosted.requests).toHaveLength(3);
      expect(s.conversation.view.messages.at(-1)).toMatchObject({ role: 'assistant', content: 'read it' });
    });
  });

  it('shows its own words when it gives up in the stream, however it sends them', async () => {
    const s = await session();
    const busy = { streamErrorValue: 'model overloaded, come back later' };
    hosted.script = Array.from({ length: 5 }, () => busy);
    await expect(run(s, 'hi')).rejects.toThrow('fake: model overloaded, come back later');
  });

  it('is not retried for an error that would only repeat (a 400)', async () => {
    const s = await session();
    hosted.script = [{ error: { status: 400, message: 'bad field' } }, { content: 'never' }];
    await expect(run(s, 'hi')).rejects.toThrow();
    expect(hosted.requests).toHaveLength(1);
  });
});
