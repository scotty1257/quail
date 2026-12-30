import { afterEach, describe, expect, it, vi } from 'vitest';
import { chatStream, type StreamEvent } from '../src/llm/client';
import { ThinkSplitter, toOpenAIMessages } from '../src/llm/openai';
import { DEFAULT_PROVIDERS, listProviders, missingKey, remoteModel, setProviders } from '../src/llm/providers';
import { FakeOpenAI } from './fake-openai';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  setProviders(DEFAULT_PROVIDERS);
});

describe('remoteModel', () => {
  it('routes by provider prefix and keeps the rest of the id', () => {
    vi.stubEnv('OPENROUTER_API_KEY', 'sk-or');
    const r = remoteModel('openrouter/nousresearch/hermes-4-405b')!;
    expect(r).toMatchObject({
      provider: 'openrouter',
      id: 'nousresearch/hermes-4-405b',
      baseUrl: 'https://openrouter.ai/api/v1',
      apiKey: 'sk-or',
    });
    expect(remoteModel('nous/Hermes-4-70B')).toMatchObject({
      provider: 'nous',
      id: 'Hermes-4-70B',
      baseUrl: 'https://inference-api.nousresearch.com/v1',
    });
  });
  it('routes nvidia/<org>/<model> to NVIDIA NIM with NVIDIA_API_KEY', () => {
    vi.stubEnv('NVIDIA_API_KEY', 'nvapi-k');
    expect(remoteModel('nvidia/nvidia/nemotron-3.5-bolt-e4b')).toMatchObject({
      provider: 'nvidia',
      id: 'nvidia/nemotron-3.5-bolt-e4b',
      baseUrl: 'https://integrate.api.nvidia.com/v1',
      apiKey: 'nvapi-k',
      keyHint: 'quail setup nvidia (or export NVIDIA_API_KEY=…)',
    });
  });
  it('leaves Ollama names (including namespaced ones) alone', () => {
    expect(remoteModel('qwen3.5:4b')).toBeUndefined();
    expect(remoteModel('hf.co/user/model:Q4')).toBeUndefined();
  });
  it('supports custom providers and inline keys', () => {
    setProviders({ ...DEFAULT_PROVIDERS, local: { baseUrl: 'http://x:8000/v1/', apiKey: 'k' } });
    expect(remoteModel('local/m')).toMatchObject({ baseUrl: 'http://x:8000/v1', apiKey: 'k', id: 'm' });
  });
});

describe('toOpenAIMessages', () => {
  it('assigns tool-call ids and pairs tool results in order', () => {
    const out = toOpenAIMessages([
      { role: 'user', content: 'hi' },
      {
        role: 'assistant',
        content: '',
        tool_calls: [{ function: { name: 'a', arguments: { x: 1 } } }, { function: { name: 'b', arguments: {} } }],
      },
      { role: 'tool', content: 'ra', tool_name: 'a' },
      { role: 'tool', content: 'rb', tool_name: 'b' },
    ]);
    expect(out[1]).toEqual({
      role: 'assistant',
      content: null,
      tool_calls: [
        { id: 'call_0', type: 'function', function: { name: 'a', arguments: '{"x":1}' } },
        { id: 'call_1', type: 'function', function: { name: 'b', arguments: '{}' } },
      ],
    });
    expect(out[2]).toEqual({ role: 'tool', tool_call_id: 'call_0', content: 'ra' });
    expect(out[3]).toEqual({ role: 'tool', tool_call_id: 'call_1', content: 'rb' });
  });
  it('turns images into data-URL parts', () => {
    const out = toOpenAIMessages([{ role: 'user', content: 'look', images: ['iVBORw0KGgo='] }]) as {
      content: unknown[];
    }[];
    expect(out[0].content[1]).toEqual({ type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } });
  });
  it('never labels bytes a server cannot read as a PNG: it leaves them out and says so', () => {
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>').toString('base64');
    const [message] = toOpenAIMessages([{ role: 'user', content: 'look', images: [svg, '/9j/4AAQ'] }]);
    expect(message).toEqual({
      role: 'user',
      content: [
        { type: 'text', text: 'look\n[an image was left out: it is not a PNG, JPEG, GIF or WebP]' },
        { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,/9j/4AAQ' } },
      ],
    });
  });
});

describe('ThinkSplitter', () => {
  it('splits <think> even when tags straddle chunks', () => {
    const s = new ThinkSplitter();
    const parts = ['<thi', 'nk>plan it</th', 'ink>Answer', ' here'].map((c) => s.push(c));
    parts.push(s.push('', true));
    expect(parts.map((p) => p.thinking).join('')).toBe('plan it');
    expect(parts.map((p) => p.text).join('')).toBe('Answer here');
  });
  it('splits Gemma-style <|channel>thought … <channel|> (seen from NVIDIA NIM)', () => {
    const s = new ThinkSplitter();
    const parts = ['<|chan', 'nel>thought\nRead calc.py', ' first.<chan', 'nel|>Fixed it.'].map((c) => s.push(c));
    parts.push(s.push('', true));
    expect(parts.map((p) => p.thinking).join('')).toBe('Read calc.py first.');
    expect(parts.map((p) => p.text).join('')).toBe('Fixed it.');
  });
  it('drops the newline after <|channel>thought when it arrives in the next chunk', () => {
    const s = new ThinkSplitter();
    const parts = ['<|channel>thought', '\nplan<channel|>', 'ok'].map((c) => s.push(c));
    parts.push(s.push('', true));
    expect(parts.map((p) => p.thinking).join('')).toBe('plan');
    expect(parts.map((p) => p.text).join('')).toBe('ok');
  });
  it('leaves text that only looks like the start of a tag', () => {
    const s = new ThinkSplitter();
    const parts = [s.push('a <thin'), s.push('g> b <|chan'), s.push('ge', true)];
    expect(parts.map((p) => p.text).join('')).toBe('a <thing> b <|change');
  });

  // Runs chunks the way OpenAIBackend.chat does: a retract moves text already streamed out into the thinking.
  function splitStream(chunks: string[]): { text: string; thinking: string } {
    const s = new ThinkSplitter();
    let text = '';
    let thinking = '';
    for (const p of [...chunks.map((c) => s.push(c)), s.push('', true)]) {
      if (p.retract) {
        text = text.slice(p.retract.length);
        thinking += p.retract;
      }
      text += p.text;
      thinking += p.thinking;
    }
    return { text, thinking };
  }

  it('moves reasoning before an orphan </think> to thinking when the template opened <think> itself', () => {
    expect(splitStream(['Let me check the file.', '\n</think>\n\n', 'The answer is 4.'])).toEqual({
      text: 'The answer is 4.',
      thinking: 'Let me check the file.\n',
    });
  });
  it('handles an orphan </think> split across chunks', () => {
    expect(splitStream(['Reasoning here.</thi', 'nk>Answer.'])).toEqual({
      text: 'Answer.',
      thinking: 'Reasoning here.',
    });
  });
  it('keeps a normal <think> block unchanged', () => {
    expect(splitStream(['<think>a</think>b'])).toEqual({ text: 'b', thinking: 'a' });
  });
  it('leaves a reply with no tags as text', () => {
    expect(splitStream(['hello world'])).toEqual({ text: 'hello world', thinking: '' });
  });
  /** What each way to cut `reply` in two gives, and one character at a time; every one should be the same. */
  function everySplit(reply: string) {
    const cuts = [...reply].map((_, i) => [reply.slice(0, i), reply.slice(i)]);
    const results = [...cuts, [...reply]].map((chunks) => JSON.stringify(splitStream(chunks)));
    expect([...new Set(results)], reply).toHaveLength(1);
    return JSON.parse(results[0]) as { text: string; thinking: string };
  }

  it('keeps an answer that only mentions the tags whole, in any split (#234)', () => {
    for (const answer of [
      'Look for `</think>` in the stream; everything before it is reasoning.',
      'The template opens a `<think>` tag for the model. The parser waits for the close.',
      'Cut everything up to </think> in the reply, or up to "</think>".',
      'Qwen wraps it in <think> and </think>.',
      'It splits `reply</think>answer` at the tag.',
      'It ends with </think>',
      'Output:\n\n~~~\nI add.\n</think>\n4\n~~~\n\nThe last line is the answer.',
      'Output:\n<think>\nI add.\n</think>\n4',
      'It answers <think>nothing</think> to that.',
    ])
      expect(everySplit(answer)).toEqual({ text: answer, thinking: '' });
  });

  it('still ends reasoning that mentions the tags at its real close, in any split (#234)', () => {
    for (const reasoning of [
      'They ask about `</think>`, and "</think>" too.\n',
      'They ask what <think> does.\n',
      'Run `ls`.',
      'Done. ',
      '',
    ])
      expect(everySplit(`${reasoning}</think>\n\nIt ends in </think> tags.`)).toEqual({
        text: 'It ends in </think> tags.',
        thinking: reasoning,
      });
    // A reply that goes on in a native tool call has nothing after its reasoning.
    expect(everySplit('I read it first.\n</think>')).toEqual({ text: '', thinking: 'I read it first.\n' });
  });

  it('takes a second block of reasoning before the answer, and none after it began (#234)', () => {
    expect(everySplit('\n<think>a</think>\n<think>b</think>\nIt is <think>4</think>.')).toEqual({
      text: '\n\n\nIt is <think>4</think>.',
      thinking: 'ab',
    });
  });

  it('keeps a literal </think> in the answer as text after a normal <think> block', () => {
    expect(splitStream(['<think>x</think>see ', '</think> here'])).toEqual({
      text: 'see </think> here',
      thinking: 'x',
    });
  });
});

function sse(chunks: object[]): Response {
  const body = chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + ': keep-alive\n\ndata: [DONE]\n\n';
  return new Response(new TextEncoder().encode(body), { status: 200 });
}

describe('chatStream with a hosted model', () => {
  it('streams text and assembles tool calls from OpenAI deltas', async () => {
    vi.stubEnv('NOUS_API_KEY', 'nk');
    const fetchMock = vi.fn(async () =>
      sse([
        { choices: [{ delta: { content: 'Reading ' } }] },
        {
          choices: [
            {
              delta: {
                content: 'it.',
                tool_calls: [{ index: 0, id: 'c1', function: { name: 'read_file', arguments: '{"pa' } }],
              },
            },
          ],
        },
        { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'th":"a.ts"}' } }] } }] },
        { choices: [], usage: { prompt_tokens: 12, completion_tokens: 7 } },
      ]),
    );
    vi.stubGlobal('fetch', fetchMock);
    const events: StreamEvent[] = [];
    const tools = [
      {
        type: 'function',
        function: { name: 'read_file', description: '', parameters: { type: 'object', properties: {} } },
      },
    ];
    for await (const ev of chatStream('http://unused', {
      carries: undefined,
      holdsMoney: false,
      model: 'nous/Hermes-4-70B',
      messages: [{ role: 'user', content: 'go' }],
      tools,
      numCtx: 8192,
    }))
      events.push(ev);

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://inference-api.nousresearch.com/v1/chat/completions');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer nk');
    expect(JSON.parse(init.body as string)).toMatchObject({ model: 'Hermes-4-70B', stream: true, tools });

    expect(
      events
        .filter((e) => e.type === 'text')
        .map((e) => (e as { text: string }).text)
        .join(''),
    ).toBe('Reading it.');
    const done = events.at(-1) as Extract<StreamEvent, { type: 'done' }>;
    expect(done.message.tool_calls).toEqual([{ function: { name: 'read_file', arguments: { path: 'a.ts' } } }]);
    expect(done.stats).toMatchObject({ promptTokens: 12, evalTokens: 7 });
  });

  it('keeps reasoning from a template that opened <think> itself out of the stored answer', async () => {
    vi.stubEnv('NOUS_API_KEY', 'nk');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        sse([
          { choices: [{ delta: { content: 'Let me think.\n</think>\n\n' } }] },
          { choices: [{ delta: { content: 'Four.' } }] },
          { choices: [{ finish_reason: 'stop', delta: {} }] },
        ]),
      ),
    );
    const events: StreamEvent[] = [];
    for await (const ev of chatStream('http://unused', {
      carries: undefined,
      holdsMoney: false,
      model: 'nous/Hermes-4-70B',
      messages: [{ role: 'user', content: 'go' }],
      numCtx: 8192,
    }))
      events.push(ev);

    const done = events.at(-1) as Extract<StreamEvent, { type: 'done' }>;
    expect(done.message.content).toBe('Four.');
  });

  it("shows NVIDIA's error detail and how to fix the key", async () => {
    vi.stubEnv('NVIDIA_API_KEY', 'bad');
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ status: 403, title: 'Forbidden', detail: 'Authorization failed' }), {
            status: 403,
          }),
      ),
    );
    const run = async () => {
      for await (const _ of chatStream('h', {
        model: 'nvidia/x/y',
        messages: [],
        carries: undefined,
        holdsMoney: false,
        numCtx: 1,
      }));
    };
    await expect(run()).rejects.toThrow(
      /nvidia 403: Authorization failed — check your nvidia key \(quail setup nvidia/,
    );
  });

  it('keeps a readable error when detail is not a string (validation lists)', async () => {
    vi.stubEnv('NVIDIA_API_KEY', 'k');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ detail: [{ loc: ['body'], msg: 'bad' }] }), { status: 422 })),
    );
    const run = async () => {
      for await (const _ of chatStream('h', {
        model: 'nvidia/x/y',
        messages: [],
        carries: undefined,
        holdsMoney: false,
        numCtx: 1,
      }));
    };
    await expect(run()).rejects.toThrow(/^nvidia 422: \{"detail"/);
  });

  it('explains a missing key', async () => {
    vi.stubEnv('OPENROUTER_API_KEY', '');
    vi.stubEnv('QUAIL_CONFIG_DIR', '/nonexistent-quail-config'); // never a key saved on this machine
    const run = async () => {
      for await (const _ of chatStream('h', {
        model: 'openrouter/x/y',
        messages: [],
        carries: undefined,
        holdsMoney: false,
        numCtx: 1,
      }));
    };
    await expect(run()).rejects.toThrow(/quail setup openrouter \(or export OPENROUTER_API_KEY/);
  });
});

describe('a provider on this machine', () => {
  it('needs no key, while a hosted one still does', () => {
    vi.stubEnv('QUAIL_CONFIG_DIR', '/nonexistent-quail-config'); // never a key saved on this machine
    vi.stubEnv('OPENROUTER_API_KEY', '');
    setProviders({
      ...DEFAULT_PROVIDERS,
      mlx: { baseUrl: 'http://127.0.0.1:8081/v1' },
      lan: { baseUrl: 'http://gpu-box.lan:8000/v1' },
    });
    expect(missingKey(remoteModel('mlx/m')!)).toBe(false);
    expect(missingKey(remoteModel('lan/m')!)).toBe(true);
    expect(missingKey(remoteModel('openrouter/x/y')!)).toBe(true);
    const ready = Object.fromEntries(listProviders().map((p) => [p.name, p.ready]));
    expect(ready).toMatchObject({ mlx: true, lan: false, openrouter: false });
  });

  it('is sent requests without an Authorization header when no key is set, and with one when it is', async () => {
    vi.stubEnv('QUAIL_CONFIG_DIR', '/nonexistent-quail-config');
    const fake = await new FakeOpenAI('openai').start();
    try {
      setProviders({ ...DEFAULT_PROVIDERS, mlx: { baseUrl: `${fake.base}/v1` } });
      const run = async () => {
        let text = '';
        for await (const ev of chatStream('h', {
          carries: undefined,
          holdsMoney: false,
          model: 'mlx/m',
          messages: [{ role: 'user', content: 'hi' }],
          numCtx: 1,
        }))
          if (ev.type === 'text') text += ev.text;
        return text;
      };
      fake.script = [{ content: 'hello' }];
      expect(await run()).toBe('hello');
      expect(fake.headers[0].authorization).toBeUndefined();

      setProviders({ ...DEFAULT_PROVIDERS, mlx: { baseUrl: `${fake.base}/v1`, apiKey: 'secret' } });
      fake.script = [{ content: 'again' }];
      expect(await run()).toBe('again');
      expect(fake.headers[1].authorization).toBe('Bearer secret');
    } finally {
      fake.close();
    }
  });
});
