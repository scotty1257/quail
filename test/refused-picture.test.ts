import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  leaveOutAfterRefusal,
  leaveOutUnseen,
  leftOutNote,
  type PictureFault,
  pictureFault,
} from '../src/agent/refusedpicture';
import type { StoredMessage } from '../src/agent/request';
import { userTurns } from '../src/agent/revise';
import { type Config, DEFAULTS } from '../src/config';
import { savedConversation } from '../src/interaction/lifecycle';
import { BackendError, contextOverflow } from '../src/llm/backend';
import { DEFAULT_PROVIDERS, setProviders } from '../src/llm/providers';
import { createSession } from '../src/modes';
import * as store from '../src/store/db';
import { FakeOpenAI } from './fake-openai';

/**
 * A picture the model server turns down stays in the conversation, for the owner to see and to send again, but no
 * later request carries it: every message after it used to fail with the same error (#387).
 */
const hosted = new FakeOpenAI('openai');
const local = new FakeOpenAI('llama');
beforeAll(async () => {
  await hosted.start();
  await local.start();
});
afterAll(async () => {
  await hosted.close();
  await local.close();
});
afterEach(() => {
  setProviders(DEFAULT_PROVIDERS);
  hosted.reset();
  local.reset();
});

/** These run whole turns, which takes a while on a busy machine. */
const TURNS = { timeout: 30_000 };

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const REFUSED = { error: { status: 400, message: 'Failed to load image or audio file' } };

/** A new conversation, or with `saved` the one last saved under that id, opened again. */
async function session(saved?: string, model = 'fake/m') {
  const config: Config = { ...structuredClone(DEFAULTS), grounding: 'off', checkpoints: false };
  config.providers = {
    ...config.providers,
    fake: { baseUrl: `${hosted.base}/v1`, apiKey: 'k' },
    near: { kind: 'llama-server', baseUrl: `${local.base}/v1` },
  };
  setProviders(config.providers);
  const s = await createSession({
    config,
    mode: 'chat',
    cwd: mkdtempSync(join(tmpdir(), 'quail-proj-')),
    ...(saved && savedConversation(store.loadSession(saved))),
    model,
  });
  s.hostedRetryMs = 1;
  return s;
}

/** A conversation with a picture that fake/m has read and answered. */
async function answered() {
  const s = await session();
  await say(s, 'what is this?', [PNG]);
  return s;
}

/** Runs a turn and gives the notices it showed the owner. */
async function say(s: Awaited<ReturnType<typeof session>>, input: string, images?: string[]) {
  const notices: string[] = [];
  const turn = s.run(input, { signal: new AbortController().signal, approve: async () => 'yes', images });
  for await (const ev of turn) if (ev.type === 'notice') notices.push(ev.text);
  return notices;
}

const lastRequest = (server = hosted) => JSON.stringify((server.requests.at(-1) as { messages: unknown[] }).messages);

describe('a picture the model server refused', TURNS, () => {
  it('is left out of the next message, which says so to the model, and stays with the message for a retry', async () => {
    const s = await session();
    hosted.script = [REFUSED, { content: 'Four.' }, { content: 'Six.' }];
    await expect(say(s, 'what is this?', [PNG])).rejects.toThrow(
      /Failed to load image or audio file.*left out of the next messages.*\/retry/,
    );
    expect(lastRequest()).toContain('base64,');
    await say(s, 'never mind, 2+2?');
    expect(lastRequest()).not.toContain('base64,');
    expect(lastRequest()).toContain('the model server refused it');
    const second = lastRequest();
    await say(s, 'and 3+3?');
    // What was sent once stays as it was, so the server's cache holds.
    expect(lastRequest().startsWith(second.slice(0, -1))).toBe(true);
    expect(userTurns(s.conversation.view.messages)[0]).toMatchObject({ text: 'what is this?', images: [PNG] });
  });

  it('is left out too when the server gives no reason, and both are told just that', async () => {
    const s = await session();
    hosted.script = [{ error: { status: 400, message: 'Provider returned error' } }, { content: 'Four.' }];
    await expect(say(s, 'what is this?', [PNG])).rejects.toThrow(/It may be the picture, so.*\/retry/);
    await say(s, 'never mind, 2+2?');
    expect(lastRequest()).not.toContain('base64,');
    expect(lastRequest()).toContain('the model server refused the message and gave no reason');
  });

  it.each([
    'messages.5.content: Input should be a valid string',
    "Invalid 'messages[5]'. Image URLs are only allowed for messages with role 'user', but this one has role 'tool'.",
    'prompt is too long: 210000 tokens > 200000 maximum',
  ])('is left out too when only the provider behind OpenRouter gives a reason that names none: %s', async (words) => {
    const s = await session();
    const raw = JSON.stringify({ error: { message: words } });
    hosted.script = [
      { error: { status: 400, message: 'Provider returned error', metadata: { raw } } },
      { content: 'Four.' },
    ];
    const failed = await say(s, 'what is this?', [PNG]).catch((e: Error) => e.message);
    expect(failed).toContain(words);
    expect(failed).toMatch(/may be the picture.*\/retry/);
    await say(s, 'never mind, 2+2?');
    expect(lastRequest()).not.toContain('base64,');
  });

  it.each([
    ['no reason', undefined],
    ['a reason of the provider’s that names none', 'messages.5.content: Input should be a valid string'],
  ])('is left out too when the refusal comes in the stream with %s', async (_, raw) => {
    const s = await session();
    const error = { code: 400, message: 'Provider returned error', ...(raw && { metadata: { raw } }) };
    hosted.script = [{ streamErrorValue: error }, { content: 'Four.' }];
    await expect(say(s, 'what is this?', [PNG])).rejects.toThrow(/It may be the picture, so/);
    await say(s, 'never mind, 2+2?');
    expect(lastRequest()).not.toContain('base64,');
  });

  it('keeps going when the refusal is about something else, and nothing is said of it', async () => {
    const s = await session();
    hosted.script = [
      { error: { status: 400, message: "Unsupported parameter: 'top_k' is not supported with this model." } },
      { content: 'A pixel.' },
    ];
    await expect(say(s, 'what is this?', [PNG])).rejects.toThrow(/^(?!.*left out)/);
    await say(s, 'again');
    expect(lastRequest()).toContain('base64,');
  });

  it('is not asked for again and again when a hosted server names the picture in a 500', async () => {
    const s = await session();
    const blind = { error: { status: 500, message: 'image input is not supported by this model' } };
    hosted.script = [blind, { content: 'Four.' }];
    await expect(say(s, 'what is this?', [PNG])).rejects.toThrow(/not supported.*left out of the next messages/);
    expect(hosted.requests).toHaveLength(1);
    await say(s, 'never mind, 2+2?');
    // Without a picture in the request it is an error like any other, and one that says it is busy always is.
    hosted.reset();
    hosted.script = [blind, { content: 'Four.' }];
    await say(s, 'and 3+3?');
    expect(hosted.requests).toHaveLength(2);
    hosted.reset();
    hosted.script = [{ error: { status: 503, message: 'The vision model is overloaded' } }, { content: 'A pixel.' }];
    await say(s, 'what is this?', [PNG]);
    expect(hosted.requests).toHaveLength(2);
  });

  it('keeps going to the model once a reply has followed it', async () => {
    const s = await session();
    const vague = { error: { status: 400, message: 'Provider returned error' } };
    hosted.script = [{ content: 'A pixel.' }, vague, { content: 'ok' }];
    await say(s, 'what is this?', [PNG]);
    await expect(say(s, 'and now?')).rejects.toThrow(/^(?!.*left out)/);
    await say(s, 'again');
    expect(lastRequest()).toContain('base64,');
  });
});

describe('a conversation with pictures on a model that can’t see them', TURNS, () => {
  it('goes on without them, says so once, and has them again on a model that can', async () => {
    const s = await session();
    hosted.script = [{ content: 'A pixel.' }, { content: 'Red.' }];
    await say(s, 'what is this?', [PNG]);
    local.vision = false;
    local.script = [{ content: 'Four.' }, { content: 'Six.' }];
    s.model = 'near/blind';
    expect(await say(s, '2+2?')).toEqual([
      "near/blind can't see images, so the pictures sent earlier in this conversation are left out of what it reads.",
    ]);
    expect(lastRequest(local)).not.toContain('base64,');
    expect(lastRequest(local)).toContain("this model can't take it");
    const first = lastRequest(local);
    expect(await say(s, '3+3?')).toEqual([]);
    expect(lastRequest(local).startsWith(first.slice(0, -1))).toBe(true);
    s.model = 'fake/m';
    expect(await say(s, 'what colour was it?')).toEqual([]);
    expect(lastRequest()).toContain('base64,');
  });

  it('is asked for again when the trouble may pass, or the model has read it before', async () => {
    const s = await session();
    const passing = { error: { status: 500, message: 'Internal error while processing the image, please retry' } };
    hosted.script = [passing, { content: 'A pixel.' }];
    await say(s, 'what is this?', [PNG]);
    expect(hosted.requests).toHaveLength(2);
    hosted.reset();
    hosted.script = [{ error: { status: 500, message: 'Could not process image' } }, { content: 'Red.' }];
    await say(s, 'what colour is it?');
    expect(hosted.requests).toHaveLength(2);
    expect(lastRequest()).toContain('base64,');
  });

  it('gives a picture one model refused to the next one', async () => {
    const s = await session();
    hosted.script = [
      { error: { status: 404, message: 'No endpoints found that support image input' } },
      { content: 'Hello.' },
      { content: 'A pixel.' },
    ];
    await expect(say(s, 'what is this?', [PNG])).rejects.toThrow(/left out of the next messages/);
    await say(s, 'hello?');
    expect(lastRequest()).not.toContain('base64,');
    s.model = 'fake/other';
    await say(s, 'and what is this?');
    expect(lastRequest()).toContain('base64,');
  });

  it('goes on when a model switched to refuses them without a reason, which then keeps them out for it', async () => {
    const s = await session();
    const vague = { error: { status: 400, message: 'Provider returned error' } };
    hosted.script = [{ content: 'A pixel.' }, vague, { content: 'Four.' }, { content: 'Six.' }, { content: 'Red.' }];
    await say(s, 'what is this?', [PNG]);
    s.model = 'fake/other';
    await expect(say(s, '2+2?')).rejects.toThrow(/It may be the pictures sent earlier.*\/retry/);
    await say(s, '2+2?');
    expect(lastRequest()).not.toContain('base64,');
    const first = lastRequest();
    await say(s, '3+3?');
    expect(lastRequest().startsWith(first.slice(0, -1))).toBe(true);
    // The one that read them has them again.
    s.model = 'fake/m';
    await say(s, 'what colour was it?');
    expect(lastRequest()).toContain('base64,');
  });

  it('goes on too when it was opened again with that model, which has not answered them', async () => {
    const vague = { error: { status: 400, message: 'Provider returned error' } };
    hosted.script = [{ content: 'A pixel.' }, vague, { content: 'Red.' }, vague, { content: 'Four.' }];
    const { id } = await answered();
    // The model that did answer them has read them, so the same refusal is about something else.
    const same = await session(id);
    await expect(say(same, 'what colour was it?')).rejects.toThrow(/Provider returned error$/);
    await say(same, 'what colour was it?');
    expect(lastRequest()).toContain('base64,');

    const other = await session(id, 'fake/other');
    await expect(say(other, '2+2?')).rejects.toThrow(/may be the pictures sent earlier.*\/retry/);
    await say(other, '2+2?');
    expect(lastRequest()).not.toContain('base64,');
  });

  it('goes on after a hosted model has refused them, which only trying can tell', async () => {
    const s = await session();
    hosted.script = [
      { content: 'A pixel.' },
      { error: { status: 404, message: 'No endpoints found that support image input' } },
      { content: 'Four.' },
      { content: 'Six.' },
    ];
    await say(s, 'what is this?', [PNG]);
    s.model = 'fake/text-only';
    await expect(say(s, '2+2?')).rejects.toThrow(/pictures sent earlier.*left out.*\/retry/);
    await say(s, '2+2?');
    await say(s, '3+3?');
    expect(lastRequest()).not.toContain('base64,');
  });
});

describe('what a refusal says about the pictures', () => {
  const error = (message: string, status: number, kind?: BackendError['kind'], provider = 'x') =>
    new BackendError(
      `${provider} ${status}: ${message}`,
      kind ?? (status === 404 ? 'model_not_found' : status < 500 ? 'bad_request' : 'server'),
      status,
    );

  it.each<[message: string, status: number, fault: PictureFault | undefined]>([
    ['Failed to load image or audio file', 400, 'refused'],
    ['image input is not supported - hint: if this is unexpected, you may need to provide the mmproj', 500, 'refused'],
    ['No endpoints found that support image input', 404, 'refused'],
    ['You uploaded an unsupported image. Please make sure your image is valid.', 400, 'refused'],
    ['messages.0.content.1.image.source.base64.data: Image does not match the provided media type', 400, 'refused'],
    ["Invalid type for 'messages[1].content[1].image_url.url': expected a string", 400, 'refused'],
    ['Unsupported MIME type: image/heic', 400, 'refused'],
    ['The model `acme/flash` does not support images', 400, 'refused'],
    ['acme/model-8b is not a multimodal model', 400, 'refused'],
    ['Provider returned error', 400, 'unexplained'],
    ['Bad Request', 400, 'unexplained'],
    ['', 422, 'unexplained'],
    ['Payload Too Large', 413, 'unexplained'],
    ['Request exceeds the maximum allowed number of bytes', 413, 'unexplained'],
    ['Request exceeds the maximum size', 413, 'unexplained'],
    ['Request payload size exceeds the limit: 20971520 bytes.', 400, 'unexplained'],
    ['Request contains an invalid argument.', 400, 'unexplained'],
    ['Input validation error', 422, 'unexplained'],
    // About something else, though some of it names an image.
    ['acme/flash-image is not a valid model ID', 400, undefined],
    ['The model `flash-image` does not exist', 404, undefined],
    ['No such model: image', 404, undefined],
    ["Invalid schema for function 'make-image': image must be an object", 400, undefined],
    ['tools.3.input_schema: JSON schema is invalid', 400, undefined],
    ["Unsupported parameter: 'top_k' is not supported with this model.", 400, undefined],
    ['Extra inputs are not permitted', 400, undefined],
    ['Input is too long', 400, undefined],
    ['The maximum number of messages is 2048', 400, undefined],
    ['Invalid API argument: messages', 400, undefined],
    // llama-server, quoting the reply it could not parse.
    ['Failed to parse input at pos 0: The image shows a cat on a chair.', 500, undefined],
    ['Request too large for model `m` on tokens per minute (TPM): Limit 6000, Requested 9000', 413, undefined],
    ['image tokens per day: quota exceeded', 400, undefined],
    ['exceeds the available context size', 400, undefined],
    ['The input token count (1200000) exceeds the maximum number of tokens allowed (1048576).', 400, undefined],
    ['Insufficient credits', 402, undefined],
    ['out of memory', 500, undefined],
    ['Internal Server Error', 500, undefined],
  ])('%s (%i)', (message, status, fault) => {
    expect(pictureFault(error(message, status))).toBe(fault);
  });

  it('is none that a provider names only to say how long the conversation is', () => {
    const vllm =
      'The decoder prompt (length 210000) is longer than the maximum model length of 200000. Make sure that ' +
      '`max_model_len` is no smaller than the number of text tokens plus multimodal tokens. For image inputs, the ' +
      'number of image tokens depends on the number of images.';
    expect(contextOverflow(vllm)).toEqual({ tokens: undefined, window: 200_000 });
    expect(pictureFault(error(vllm, 400))).toBeUndefined();
    // Told by the provider alone, it may still be the picture: only the size of it was too much for the window.
    const said = 'x 400: Provider returned error';
    const behind = new BackendError(`${said}: ${vllm}`, 'bad_request', 400, undefined, { said });
    expect(pictureFault(behind)).toBe('unexplained');
  });

  it.each([
    ['vision', "Unsupported parameter: 'top_k' is not supported with this model.", 400],
    ['vision', 'out of memory', 500],
    ['images', 'Bad gateway', 502],
  ])('is not read from the name of a provider: %s, %s', (provider, message, status) => {
    expect(pictureFault(error(message, status, undefined, provider))).toBeUndefined();
  });

  it('is read from the whole answer when that is a proxy’s web page, and never from a key or a stop', () => {
    const page = (status: number) =>
      new BackendError(
        `x answered ${status} with an HTML error page (likely a proxy in front of http://image.host/v1).`,
        status < 500 ? 'bad_request' : 'server',
        status,
      );
    expect(pictureFault(page(413))).toBe('unexplained');
    expect(pictureFault(page(502))).toBeUndefined();
    expect(pictureFault(error('no image for you', 401, 'auth'))).toBeUndefined();
    expect(pictureFault(new Error('image'))).toBeUndefined();
  });

  it.each([
    'The input token count (1200000) exceeds the maximum number of tokens allowed (1048576).',
    "This model's maximum prompt length is 131072 but the request contains 537812 tokens.",
    'input length and `max_tokens` exceed context limit: 199000 + 8192 > 200000',
    'Please reduce the length of the messages or completion.',
  ])('knows a full context: %s', (message) => {
    expect(contextOverflow(message)).toBeDefined();
  });

  it('does not take a reply limit for one', () => {
    const message = 'max_tokens is too large: 5000. This model supports at most 4096 completion tokens';
    expect(contextOverflow(message)).toBeUndefined();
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
  const to = (model: string, sees: boolean | undefined) => ({ model, sees, here: true, server: 'http://127.0.0.1:1' });

  const stopped = reply('[Interrupted by the user — stop here unless asked to continue.]');

  it('only those no reply has followed; a reply that only says it was stopped is none', () => {
    const history = [owner('one', [PNG]), reply('Seen.'), owner('two', [PNG]), stopped, owner('three')];
    const left = leaveOutAfterRefusal(history, 'refused', 'm')?.messages ?? [];
    const refused = { unseenBy: 'm', tried: 'refused' };
    expect(left.map((m) => m.picturesLeftOut)).toEqual([undefined, undefined, refused, undefined, undefined]);
    expect(left[0]).toBe(history[0]);
    expect(left[2].images).toEqual([PNG]);
  });

  it('with advice that works: /retry sends only the last message again', () => {
    const says = (...history: StoredMessage[]) => leaveOutAfterRefusal(history, 'refused', 'm')?.says;
    expect(says(owner('one', [PNG]))).toBe(
      'The picture stays in this conversation but is left out of the next messages, so you can go on without it. To send it again, use /retry.',
    );
    expect(says(owner('one', [PNG, PNG]))).toMatch(/^The pictures stay .* To send them again, use \/retry\.$/);
    expect(says(owner('one', [PNG]), stopped, owner('two'))).toMatch(/To send it again, attach it to a new message\.$/);
    expect(says(owner('one', [PNG]), stopped, owner('two', [PNG]))).toMatch(
      /To send them again, attach them to a new message\.$/,
    );
  });

  it('none for a refusal without a reason when each one has been answered', () => {
    expect(
      leaveOutAfterRefusal([owner('one', [PNG]), reply('Seen.'), owner('two')], 'unexplained', 'm'),
    ).toBeUndefined();
  });

  it('those a model has refused stay out for it, though its server says it can see', () => {
    const history = [owner('one', [PNG]), reply('Seen.'), owner('two')];
    const left = leaveOutAfterRefusal(history, 'unexplained', 'b', 'a')?.messages ?? [];
    expect(leftOutNote(left[0])).toBeDefined();
    expect(leaveOutUnseen(left, to('b', true))[0]).toBe(left[0]);
    expect(leaveOutUnseen(left, to('a', undefined))[0].picturesLeftOut).toBeUndefined();
    // The model that answered them has read them, so its refusal is about something else.
    expect(leaveOutAfterRefusal(history, 'unexplained', 'a', 'a')).toBeUndefined();
  });

  it('all of them, a tool’s too, for a model that can’t see, until another model may', () => {
    const shot: StoredMessage = {
      role: 'tool',
      tool_name: 'screen',
      content: 'The window.',
      images: [PNG],
      takenFor: 'http://127.0.0.1:1',
    };
    const history = [owner('one', [PNG]), reply('Seen.'), shot, owner('two')];
    const blind = leaveOutUnseen(history, to('a', false));
    expect(blind.map((m) => leftOutNote(m) !== undefined)).toEqual([true, false, true, false]);
    // The same model, whether it is known not to see or can't be asked: nothing already sent changes.
    expect(leaveOutUnseen(blind, to('a', false)).every((m, i) => m === blind[i])).toBe(true);
    expect(leaveOutUnseen(blind, to('a', undefined)).every((m, i) => m === blind[i])).toBe(true);
    expect(leaveOutUnseen(blind, to('b', undefined))).toEqual(history);
    expect(leaveOutUnseen(blind, to('a', true))).toEqual(history);
  });
});
