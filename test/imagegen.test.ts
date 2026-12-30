import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { approvalFor } from '../src/agent/approval';
import type { DataKind } from '../src/autonomy/label';
import { DEFAULTS as DEFAULT_CONFIG } from '../src/config';
import { toolsFor } from '../src/modes';
import { imageGenTool } from '../src/tools/imagegen';
import type { ToolContext, ToolDef } from '../src/tools/registry';
import { traitsOf } from '../src/tools/traits';
import type { RequestCost } from '../src/util/cost';
import { HOLDS_NOTHING } from './helpers';

/** With OpenRouter. test/imagegen-local.test.ts has the pictures that are drawn on this Mac. */
const DEFAULTS = { ...DEFAULT_CONFIG, images: { ...DEFAULT_CONFIG.images, local: false } };

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
const dataUrl = (b: Buffer, mime = 'image/png') => `data:${mime};base64,${b.toString('base64')}`;

let cwd: string;
beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'quail-imagegen-'));
  vi.stubEnv('OPENROUTER_API_KEY', 'k');
});
afterEach(() => vi.unstubAllEnvs());

const ctx = (): ToolContext => ({ cwd, config: DEFAULTS, signal: new AbortController().signal, ...HOLDS_NOTHING });
/** In a conversation that has read the owner's mail and their files, with these kinds shared. */
const afterMail = (background: boolean, ...shared: DataKind[]): ToolContext => ({
  ...ctx(),
  carries: () => ({ holds: ['mail', 'files'], background, shared }),
});

type Body = { model: string; modalities: string[]; messages: { role: string; content: unknown[] }[] };
type Call = { url: string; init: RequestInit; body: Body };
function fakeFetch(reply: unknown, status = 200) {
  const calls: Call[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({ url, init, body: JSON.parse(String(init.body)) });
    return new Response(JSON.stringify(reply), { status, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}
const imageReply = (text = '') => ({
  choices: [{ message: { content: text, images: [{ type: 'image_url', image_url: { url: dataUrl(PNG) } }] } }],
});

function tool(config = DEFAULTS, fetchImpl?: typeof fetch): ToolDef {
  return imageGenTool(config, { fetchImpl });
}

describe('generate_image', () => {
  it('posts the prompt to OpenRouter chat completions asking for an image', async () => {
    const { calls, fetchImpl } = fakeFetch(imageReply());
    await tool(DEFAULTS, fetchImpl).run({ prompt: 'a quail' }, ctx());
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://openrouter.ai/api/v1/chat/completions');
    expect(calls[0].init.method).toBe('POST');
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer k');
    expect(headers['X-Title']).toBe('quail');
    expect(calls[0].body.model).toBe('google/gemini-3.1-flash-image');
    expect(calls[0].body.modalities).toEqual(['image', 'text']);
    expect('stream' in calls[0].body).toBe(false);
    expect(calls[0].body.messages).toEqual([{ role: 'user', content: [{ type: 'text', text: 'a quail' }] }]);
  });

  it('asks nobody for a picture in a conversation that has what the owner keeps on this Mac', async () => {
    const { calls, fetchImpl } = fakeFetch(imageReply());
    const draw = (on: ToolContext) => tool(DEFAULTS, fetchImpl).run({ prompt: 'a quail' }, on);
    expect(await draw(afterMail(false))).toEqual({
      output: "No picture was made: this conversation has your mail in it, and you don't let mail go to OpenRouter.",
      isError: true,
      summary: 'kept on this Mac',
    });
    // By itself quail is held to the files too, which a chat sends as it always did.
    expect(await draw(afterMail(true, 'mail'))).toMatchObject({ isError: true, summary: 'kept on this Mac' });
    expect(calls).toEqual([]);
    expect(await draw(afterMail(false, 'mail'))).not.toHaveProperty('isError', true);
    expect(calls).toHaveLength(1);
  });

  it('saves the picture and shows it, naming the relative path and the model text', async () => {
    const { fetchImpl } = fakeFetch(imageReply('Here you go.'));
    const r = await tool(DEFAULTS, fetchImpl).run({ prompt: 'a quail' }, ctx());
    expect(typeof r).toBe('object');
    const res = r as Exclude<typeof r, string>;
    expect(res.isError).toBeFalsy();
    expect(res.shownImages).toHaveLength(1);
    const { path, mime } = res.shownImages![0];
    expect(mime).toBe('image/png');
    expect(existsSync(path)).toBe(true);
    expect(readFileSync(path).equals(PNG)).toBe(true);
    expect(res.output).toMatch(/\.quail\/images\/\d{4}-\d{2}-\d{2}-[0-9a-f]{8}\.png/);
    expect(res.output).not.toContain(cwd);
    expect(res.output).toContain('Here you go.');
  });

  it('sends an image to edit as a data URL part', async () => {
    writeFileSync(join(cwd, 'in.png'), PNG);
    const { calls, fetchImpl } = fakeFetch(imageReply());
    await tool(DEFAULTS, fetchImpl).run({ prompt: 'make it blue', image: 'in.png' }, ctx());
    expect(calls[0].body.messages[0].content).toEqual([
      { type: 'text', text: 'make it blue' },
      { type: 'image_url', image_url: { url: dataUrl(PNG) } },
    ]);
  });

  it('says so when the image to edit is missing or not a picture', async () => {
    const { calls, fetchImpl } = fakeFetch(imageReply());
    const t = tool(DEFAULTS, fetchImpl);
    const missing = (await t.run({ prompt: 'x', image: 'nope.png' }, ctx())) as { isError?: boolean; output: string };
    expect(missing.isError).toBe(true);
    expect(missing.output).toContain('nope.png');
    writeFileSync(join(cwd, 'a.txt'), 'hello');
    const text = (await t.run({ prompt: 'x', image: 'a.txt' }, ctx())) as { isError?: boolean; output: string };
    expect(text.isError).toBe(true);
    expect(text.output).toMatch(/png, jpeg, webp or gif/);
    expect(calls).toHaveLength(0);
  });

  it('uses the model from config imageModel', async () => {
    const { calls, fetchImpl } = fakeFetch(imageReply());
    await tool({ ...DEFAULTS, imageModel: 'openai/other-image' }, fetchImpl).run({ prompt: 'x' }, ctx());
    expect(calls[0].body.model).toBe('openai/other-image');
  });

  it('names OPENROUTER_API_KEY when there is no key', async () => {
    vi.stubEnv('OPENROUTER_API_KEY', '');
    const { calls, fetchImpl } = fakeFetch(imageReply());
    const r = (await tool(DEFAULTS, fetchImpl).run({ prompt: 'x' }, ctx())) as { isError?: boolean; output: string };
    expect(r.isError).toBe(true);
    expect(r.output).toContain('OPENROUTER_API_KEY');
    expect(calls).toHaveLength(0);
  });

  it('tells the user what to do when the request times out', async () => {
    const fetchImpl = (async () => {
      throw new DOMException('The operation was aborted due to timeout.', 'TimeoutError');
    }) as unknown as typeof fetch;
    const r = (await tool(DEFAULTS, fetchImpl).run({ prompt: 'x' }, ctx())) as { isError?: boolean; output: string };
    expect(r.isError).toBe(true);
    expect(r.output).toBe(
      'OpenRouter took over 2 minutes to make the picture. Try again, or set imageModel to another model.',
    );
  });

  it('rethrows the abort of the session signal', async () => {
    const abort = new AbortController();
    abort.abort();
    const fetchImpl = (async () => {
      throw new DOMException('aborted', 'AbortError');
    }) as unknown as typeof fetch;
    await expect(tool(DEFAULTS, fetchImpl).run({ prompt: 'x' }, { ...ctx(), signal: abort.signal })).rejects.toThrow(
      'aborted',
    );
  });

  it('reports an HTTP error with its status and OpenRouter message', async () => {
    const { fetchImpl } = fakeFetch({ error: { code: 402, message: 'Insufficient credits' } }, 402);
    const r = (await tool(DEFAULTS, fetchImpl).run({ prompt: 'x' }, ctx())) as { isError?: boolean; output: string };
    expect(r.isError).toBe(true);
    expect(r.output).toContain('402');
    expect(r.output).toContain('Insufficient credits');
  });

  it('quotes the model text when the reply holds no image', async () => {
    const { fetchImpl } = fakeFetch({ choices: [{ message: { content: 'I cannot draw that.' } }] });
    const r = (await tool(DEFAULTS, fetchImpl).run({ prompt: 'x' }, ctx())) as { isError?: boolean; output: string };
    expect(r.isError).toBe(true);
    expect(r.output).toContain('I cannot draw that.');
  });

  it('refuses a reply whose picture is not an image, saving nothing', async () => {
    const bad = {
      choices: [{ message: { images: [{ image_url: { url: dataUrl(Buffer.from('<svg/>'), 'image/svg+xml') } }] } }],
    };
    const { fetchImpl } = fakeFetch(bad);
    const r = (await tool(DEFAULTS, fetchImpl).run({ prompt: 'x' }, ctx())) as { isError?: boolean; output: string };
    expect(r.isError).toBe(true);
    expect(existsSync(join(cwd, '.quail'))).toBe(false);
  });

  it('writes a request error when the network fails', async () => {
    const fetchImpl = (async () => {
      throw new Error('socket hang up');
    }) as unknown as typeof fetch;
    const r = (await tool(DEFAULTS, fetchImpl).run({ prompt: 'x' }, ctx())) as { isError?: boolean; output: string };
    expect(r.isError).toBe(true);
    expect(r.output).toContain('socket hang up');
  });
});

describe('what a picture cost', () => {
  /** What the tool says it paid, for a request that ends as `fetchImpl` has it. */
  async function paid(fetchImpl: typeof fetch, signal = new AbortController().signal, args: object = {}) {
    const said: [string, RequestCost][] = [];
    const paidFor: ToolContext['paidFor'] = (on, cost, model) => {
      expect(model).toBe('openrouter/google/gemini-3.1-flash-image');
      said.push([on, cost]);
    };
    const c: ToolContext = { ...ctx(), signal, paidFor };
    await Promise.resolve(tool(DEFAULTS, fetchImpl).run({ prompt: 'a quail', ...args }, c)).catch(() => {});
    return said;
  }
  const failing = (e: unknown) => (async () => Promise.reject(e)) as unknown as typeof fetch;
  const broken = (code: string) => failing(Object.assign(new TypeError('fetch failed'), { cause: { code } }));
  const unknown = [['pictures', { costUnknown: true }]];

  it('is what the reply reports, with what the provider bills the owner’s own key', async () => {
    const usage = { cost: 0.04 };
    expect(await paid(fakeFetch({ ...imageReply(), usage }).fetchImpl)).toEqual([['pictures', { costUsd: 0.04 }]]);
    const own = { cost: 0.001, is_byok: true, cost_details: { upstream_inference_cost: 0.04 } };
    const [[, cost]] = await paid(fakeFetch({ ...imageReply(), usage: own }).fetchImpl);
    expect(cost).toEqual({ costUsd: expect.closeTo(0.041) });
  });

  it('counts a reply that holds no picture', async () => {
    const reply = { choices: [{ message: { content: 'I can’t draw that.' } }], usage: { cost: 0.01 } };
    expect(await paid(fakeFetch(reply).fetchImpl)).toEqual([['pictures', { costUsd: 0.01 }]]);
  });

  it.each([undefined, null, 'free', { cost: '0.04' }, { cost: 0, is_byok: true }])(
    'is unknown when the usage is %j',
    async (usage) => expect(await paid(fakeFetch({ ...imageReply(), usage }).fetchImpl)).toEqual(unknown),
  );

  it('is unknown when OpenRouter took the request and gave no reply that can be read', async () => {
    const half = (async () => new Response('{"choices":[{"mess')) as unknown as typeof fetch;
    const timeout = new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    for (const f of [half, failing(timeout), broken('UND_ERR_SOCKET'), broken('UND_ERR_HEADERS_TIMEOUT')])
      expect(await paid(f)).toEqual(unknown);
  });

  it('is unknown when the owner stops it once it was sent, and nothing before that', async () => {
    const stop = new AbortController();
    const stops = (async () => {
      stop.abort();
      throw new DOMException('This operation was aborted', 'AbortError');
    }) as unknown as typeof fetch;
    expect(await paid(stops, stop.signal)).toEqual(unknown);
    expect(await paid(failing(new DOMException('aborted', 'AbortError')), AbortSignal.abort())).toEqual([]);
  });

  it('is nothing when OpenRouter refused, was never reached, or was never asked', async () => {
    expect(await paid(fakeFetch({ error: { message: 'No credits' } }, 402).fetchImpl)).toEqual([]);
    expect(await paid(fakeFetch({ error: { message: 'Busy', code: 429 } }).fetchImpl)).toEqual([['pictures', {}]]);
    for (const code of ['ECONNREFUSED', 'ENOTFOUND']) expect(await paid(broken(code))).toEqual([]);
    expect(await paid(fakeFetch(imageReply()).fetchImpl, undefined, { image: 'gone.png' })).toEqual([]);
  });
});

describe('the generate_image definition', () => {
  it('has fixed text whatever the config says, so the tool list stays byte-identical', () => {
    const a = imageGenTool(DEFAULTS);
    const b = imageGenTool({ ...DEFAULTS, imageModel: 'x/y' });
    expect(a.name).toBe('generate_image');
    expect(a.description).toBe(
      'Make a picture from a description and save it in the project. Only when the user asks for an image.',
    );
    expect(JSON.stringify(a.schema.toJSONSchema())).toBe(JSON.stringify(b.schema.toJSONSchema()));
    expect(Object.keys(a.schema.shape)).toEqual(['prompt', 'image']);
  });

  it('is a write that sends data out and reads its image path under the read rules', () => {
    const t = imageGenTool(DEFAULTS);
    expect(t.risk).toBe('write');
    const traits = traitsOf(t);
    expect(traits.sendsOut).toBe(true);
    expect(traits.underReadRules).toBe(true);
  });

  it('always asks about an image path that is a secret file, and otherwise leaves it to the mode', () => {
    const t = imageGenTool(DEFAULTS);
    const outside = mkdtempSync(join(tmpdir(), 'quail-imagegen-out-'));
    writeFileSync(join(outside, '.env'), 'K=1');
    expect(t.alwaysAsk?.({ prompt: 'x', image: join(outside, '.env') }, ctx())).toBeTruthy();
    expect(t.alwaysAsk?.({ prompt: 'x', image: 'a.png' }, ctx())).toBeUndefined();
    expect(t.alwaysAsk?.({ prompt: 'x' }, ctx())).toBeUndefined();
  });
});

describe('permission rules on the image to edit', () => {
  const judge = (rules: { deny?: string[]; ask?: string[] }, image: string | undefined, auto = true) =>
    approvalFor(imageGenTool(DEFAULTS), { prompt: 'x', image }, 'write', {
      rules: { allow: [], deny: rules.deny ?? [], ask: rules.ask ?? [] },
      cwd,
      ctx: ctx(),
      auto,
      allowed: new Set(),
    });

  it('refuses an image a deny rule on read_file covers, so nothing is sent', () => {
    expect(judge({ deny: ['read_file(.env*)'] }, '.env.local')).toMatchObject({ ask: false, deny: expect.any(String) });
  });

  it('asks, even in auto mode, for an image an ask rule on read_file covers', () => {
    expect(judge({ ask: ['read_file(secrets/**)'] }, 'secrets/a.png')).toMatchObject({ ask: true });
  });

  it('leaves an image no rule covers to the mode', () => {
    const rules = { deny: ['read_file(.env*)'], ask: ['read_file(secrets/**)'] };
    expect(judge(rules, 'pics/a.png')).toEqual({ ask: false });
    expect(judge(rules, undefined)).toEqual({ ask: false });
    expect(judge(rules, 'pics/a.png', false)).toEqual({ ask: true });
  });
});

describe('modes', () => {
  const names = (mode: 'ask' | 'chat' | 'code' | 'work') => toolsFor(mode, DEFAULTS).map((t) => t.name);
  it('lists generate_image in chat and code, not in ask or work', () => {
    expect(names('chat')).toContain('generate_image');
    expect(names('code')).toContain('generate_image');
    expect(names('ask')).not.toContain('generate_image');
    expect(names('work')).not.toContain('generate_image');
  });

  it('keeps it out of the declared code tools (reached through tool_search)', () => {
    expect(toolsFor('code', DEFAULTS).find((t) => t.name === 'generate_image')?.tier).toBe('extra');
  });
});
