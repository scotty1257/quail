import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { leaveOutRefused, mayRefusePicture, PICTURE_LEFT_OUT } from '../src/agent/refusedpicture';
import type { StoredMessage } from '../src/agent/request';
import { userTurns } from '../src/agent/revise';
import { type Config, DEFAULTS } from '../src/config';
import { BackendError } from '../src/llm/backend';
import { DEFAULT_PROVIDERS, setProviders } from '../src/llm/providers';
import { FakeOpenAI } from './fake-openai';

/**
 * A picture the model server turns down stays in the conversation, for the owner to see and to send again, but no
 * later request carries it: every message after it used to fail with the same error (#387).
 */
const hosted = new FakeOpenAI('openai');
beforeAll(() => hosted.start());
afterAll(() => hosted.close());
afterEach(() => {
  setProviders(DEFAULT_PROVIDERS);
  hosted.reset();
});

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const REFUSED = { error: { status: 400, message: 'Failed to load image or audio file' } };

async function session() {
  const { createSession } = await import('../src/modes');
  const config: Config = { ...structuredClone(DEFAULTS), grounding: 'off', checkpoints: false };
  config.providers = { ...config.providers, fake: { baseUrl: `${hosted.base}/v1`, apiKey: 'k' } };
  setProviders(config.providers);
  const s = await createSession({
    config,
    mode: 'chat',
    cwd: mkdtempSync(join(tmpdir(), 'quail-proj-')),
    model: 'fake/m',
  });
  s.hostedRetryMs = 1;
  return s;
}

async function say(s: Awaited<ReturnType<typeof session>>, input: string, images?: string[]) {
  const turn = s.run(input, { signal: new AbortController().signal, approve: async () => 'yes', images });
  for await (const _ of turn);
}

const lastRequest = () => JSON.stringify((hosted.requests.at(-1) as { messages: unknown[] }).messages);

describe('a picture the model server refused', () => {
  it('is left out of the next message, which says so to the model, and stays with the message for a retry', async () => {
    const s = await session();
    hosted.script = [REFUSED, { content: 'Four.' }, { content: 'Six.' }];
    await expect(say(s, 'what is this?', [PNG])).rejects.toThrow(
      /Failed to load image or audio file.*left out of the next messages.*\/retry/,
    );
    expect(lastRequest()).toContain('base64,');
    await say(s, 'never mind, 2+2?');
    expect(lastRequest()).not.toContain('base64,');
    expect(lastRequest()).toContain(PICTURE_LEFT_OUT);
    const second = lastRequest();
    await say(s, 'and 3+3?');
    // What was sent once stays as it was, so the server's cache holds.
    expect(lastRequest().startsWith(second.slice(0, -1))).toBe(true);
    expect(userTurns(s.conversation.view.messages)[0]).toMatchObject({ text: 'what is this?', images: [PNG] });
  });

  it('keeps going to the model once a reply has followed it', async () => {
    const s = await session();
    hosted.script = [{ content: 'A pixel.' }, { error: { status: 400, message: 'bad sampling' } }, { content: 'ok' }];
    await say(s, 'what is this?', [PNG]);
    await expect(say(s, 'and now?')).rejects.toThrow(/^(?!.*left out)/);
    await say(s, 'again');
    expect(lastRequest()).toContain('base64,');
  });
});

describe('which errors may be about a picture', () => {
  const error = (message: string, kind: BackendError['kind'], status?: number) =>
    new BackendError(message, kind, status);

  it.each([
    ['a 400 that says so', error('x 400: Failed to load image or audio file', 'bad_request', 400), true],
    ['a 400 that says nothing', error('openrouter 400: Provider returned error', 'bad_request', 400), true],
    ['no projector', error('x 500: image input is not supported - hint: mmproj', 'server', 500), true],
    ['no such route', error('x 404: No endpoints found that support image input', 'model_not_found', 404), true],
    ['a full context', error('x 400: exceeds the available context size', 'bad_request', 400), false],
    ['no credit', error('x 402: Insufficient credits', 'bad_request', 402), false],
    ['a wrong key', error('x 401: no image for you', 'auth', 401), false],
    ['a crash', error('x 500: out of memory', 'server', 500), false],
    ['a stop', new Error('aborted'), false],
  ])('%s', (_what, e, may) => {
    expect(mayRefusePicture(e)).toBe(may);
  });
});

describe('which pictures are left out', () => {
  const owner = (content: string, images?: string[]): StoredMessage => ({
    role: 'user',
    kind: 'owner',
    content,
    ...(images ? { images } : {}),
  });
  const reply = (content: string): StoredMessage => ({ role: 'assistant', content });

  it('only those no reply has followed; a reply that only says it was stopped is none', () => {
    const history = [
      owner('one', [PNG]),
      reply('Seen.'),
      owner('two', [PNG]),
      reply('[Interrupted by the user — stop here unless asked to continue.]'),
      owner('three'),
    ];
    const left = leaveOutRefused(history);
    expect(left.map((m) => m.pictureRefused ?? false)).toEqual([false, false, true, false, false]);
    expect(left[0]).toBe(history[0]);
    expect(left[2].images).toEqual([PNG]);
  });
});
