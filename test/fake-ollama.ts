import { createServer, get, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * A fake Ollama server: each /api/chat request pops the next scripted reply and streams it as NDJSON.
 * It simulates a KV prefix cache (the longest common prefix with the previous prompt is "cached"),
 * so tests can check cache metrics end to end.
 */
export type Reply = {
  content?: string;
  thinking?: string;
  /**
   * FakeOpenAI: the reply's `reasoning_details` as OpenRouter streams them, one list per event, each with its text in
   * `reasoning` beside it; a reply sent `whole` has them all in its message.
   */
  reasoningDetails?: unknown[][];
  tool_calls?: { function: { name: string; arguments: Record<string, unknown> } }[];
  delayMs?: number;
  /** FakeOpenAI: stream each tool call's arguments in 8 pieces, this far apart (a long call being generated). */
  toolDelayMs?: number;
  /** FakeOpenAI: stream each tool call's arguments in pieces this many characters long (a token is about 4). */
  argChunk?: number;
  /**
   * FakeOpenAI: honour the request's max_tokens, counting 4 characters a token as the prompt count does: tool-call
   * arguments past it are cut off and the reply ends for length.
   */
  honorMaxTokens?: boolean;
  /** FakeOpenAI: the prompt and reply token counts to report, in place of 4 characters a token and 10. */
  promptTokens?: number;
  decodeTokens?: number;
  /** FakeOpenAI: more of the usage to report beside the counts, as OpenRouter's `cost`. */
  usage?: Record<string, unknown>;
  /**
   * FakeOpenAI: stream the last tool call's arguments as this raw text instead of its JSON (a call whose arguments a
   * reply cut off at its token limit never finished).
   */
  cutArguments?: string;
  /** Stream nothing until the client gives up (watchdog tests). */
  hang?: boolean;
  /**
   * Stream nothing until this resolves, for a test that does something while the reply is awaited. A
   * delayMs long enough on a quiet Mac runs out on a busy one, and the turn is over before the test has acted (#345).
   */
  until?: Promise<unknown>;
  /** FakeOllama: content streamed before `until`, for a test that acts in the middle of a reply. */
  first?: string;
  doneReason?: string;
  /** Stream the content, then close the response without the final chunk (a server that died mid-reply). */
  truncate?: boolean;
  /** FakeOpenAI: drop the connection before answering, so the client's fetch fails (a network blip). */
  dropConnection?: boolean;
  /**
   * FakeOpenAI: how the stream ends: [DONE] alone and without its trailing newline, finish_reason without [DONE],
   * or [DONE] alone.
   */
  sseEnd?: 'done-no-newline' | 'no-done' | 'no-finish';
  /** load_duration to report, in ms (default 1): over 500 ms quail counts the request as a model reload. */
  loadMs?: number;
  /**
   * Respond with this HTTP error instead. FakeOpenAI: `retryAfter` is its Retry-After header, and `metadata` stands beside
   * the message, where OpenRouter puts the provider's own words.
   */
  error?: { status: number; message: string; retryAfter?: string; metadata?: object };
  /** FakeOpenAI: with `truncate`, the connection also ends in the middle of a line. */
  cutLine?: boolean;
  /**
   * Stream the content, then this error in the stream (a 200 response the server gave up on, as Ollama does).
   * FakeOpenAI: a string is sent as the error's message, anything else as the whole `error` value.
   */
  streamError?: string;
  streamErrorValue?: unknown;
  /** FakeOpenAI: with `streamErrorValue`, the error's event also ends the reply (`finish_reason`), as OpenRouter's does. */
  errorFinishes?: boolean;
  /**
   * FakeOpenAI: read the prompt first, with the headers of the reply sent as that begins, and say so to a request that
   * asked (`return_progress`), as llama-server does: each of `reports` as the `prompt_progress` of a chunk with nothing
   * of the reply in it, `everyMs` apart. `ends` leaves the read unfinished: nothing more comes, or the connection
   * drops.
   */
  reading?: { reports: unknown[]; everyMs?: number; ends?: 'hang' | 'drop' };
  /** FakeOpenAI: send this many keep-alive comments first, as OpenRouter does while a model is busy. */
  keepAlive?: { count: number; everyMs: number };
  /**
   * FakeOpenAI: send the reply in one piece, as a server that ignores `stream: true` does: a JSON body, or one event
   * with a `message` in place of deltas. 'pieces' streams it, each piece in a `message`; 'after' streams deltas and
   * then sends the whole `message` once more.
   */
  whole?: 'json' | 'event' | 'pieces' | 'after';
  /** FakeOpenAI: with `whole`, this object in place of the reply. */
  body?: object;
};

export interface FakeRequest {
  model: string;
  messages: {
    role: string;
    content: string;
    thinking?: string;
    tool_calls?: unknown[];
    tool_name?: string;
    images?: unknown[];
  }[];
  tools?: { function: { name: string } }[];
  think?: boolean | string;
  options?: Record<string, unknown>;
  format?: unknown;
  truncate?: boolean;
  keep_alive?: string;
}

/** A stand-in for the chat template: what the server would tokenize. */
export const renderFake = (r: Pick<FakeRequest, 'messages' | 'tools'>) =>
  JSON.stringify(r.tools ?? []) +
  r.messages
    .map(
      (m) =>
        `<${m.role}>${m.thinking ? `<think>${m.thinking}</think>` : ''}${m.content}${m.tool_calls ? JSON.stringify(m.tool_calls) : ''}`,
    )
    .join('');

/** A promise for a scripted reply's `until`, and the function that lets the reply go. */
export function held(): { until: Promise<void>; release: () => void } {
  let release = () => {};
  const until = new Promise<void>((r) => {
    release = r;
  });
  return { until, release };
}

const fourToAToken = (text: string) => Math.ceil(text.length / 4);

export class FakeOllama {
  script: Reply[] = [];
  requests: FakeRequest[] = [];
  /** Report prompt_eval_cached_count (newer Ollama) or leave it out (older builds). */
  reportCached = true;
  /** Whether the final chunk says how many tokens the prompt and the reply were. */
  reportsCounts = true;
  host = '';
  /**
   * Cut a prompt longer than this many tokens as Ollama does, without a word: the oldest messages after the system
   * prompt go until the rest fits, and the counts are of what is left. `cut` has how many went, by request.
   */
  window?: number;
  cut: number[] = [];
  /** With `window`, a request with `truncate: false` is refused instead, and counted here; an old build cuts it too. */
  refused = 0;
  knowsTruncate = true;
  /** The tokens of a rendered prompt or reply; a test can make some text denser than quail estimates. */
  tokensOf = fourToAToken;
  /** Answer some requests without consuming the script (e.g. compaction requests). */
  responder?: (req: FakeRequest) => Reply | undefined;
  /** Set by tests to observe aborted streams. */
  aborted = 0;
  /** Render the think flag at the top of the prompt, as templates with a reasoning line in the system prompt do. */
  thinkInTemplate = false;
  /** What /api/ps reports as loaded, or 'error' to answer it with a 500. */
  ps: string[] | 'error' = [];
  /** /api/ps requests served. */
  psCalls = 0;
  /** What /api/show reports each model can do. */
  capabilities = ['completion', 'tools', 'thinking'];
  /** Models that Ollama passes on to its cloud, whatever they are called: /api/show and /api/tags name the address. */
  cloud: string[] = [];
  /** Answer /api/show once this settles (see held), as a server that is busy loading a model does. */
  showing?: Promise<void>;
  /** Paths it takes requests for and never answers, as a stuck server does, and the requests it left so. */
  stuck: readonly string[] = [];
  unanswered: string[] = [];
  /** The models it was asked to unload. */
  unloaded: string[] = [];
  /** The models that also see pictures. */
  vision: string[] = [];
  /** Answer /api/tags once this settles, as a server that is busy does. */
  listing?: Promise<void>;
  /** The template /api/show gives for a model. */
  template = (model: string) => `template for ${model}`;
  private server?: Server;
  /** The previous prompt per model: each loaded model has its own KV cache, so a model switched to starts cold. */
  private lastPrompt = new Map<string, string>();

  async start() {
    this.server = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', async () => {
        const j = body ? JSON.parse(body) : {};
        if (req.url === '/idle') return res.end();
        if (this.stuck.includes(req.url ?? '')) return void this.unanswered.push(req.url!);
        if (req.url === '/api/tags') {
          await this.listing;
          return res.end(
            JSON.stringify({
              models: [
                { name: 'small', size: 1, modified_at: new Date().toISOString(), details: {} },
                { name: 'big', size: 2, modified_at: new Date().toISOString(), details: {} },
                ...this.cloud.map((name) => ({
                  name,
                  size: 3,
                  modified_at: new Date().toISOString(),
                  details: {},
                  ...this.cloudFields(name),
                })),
              ],
            }),
          );
        }
        if (req.url === '/api/generate' && j.keep_alive === 0) {
          this.unloaded.push(j.model);
          if (this.ps !== 'error') this.ps = this.ps.filter((name) => name !== j.model);
        }
        if (req.url === '/api/generate') return res.end(JSON.stringify({ done: true, response: '' }));
        if (req.url === '/api/embed') return res.writeHead(404).end('{"error":"model not found"}');
        if (req.url === '/api/show') {
          await this.showing;
          return res.end(
            JSON.stringify({
              template: this.template(j.model),
              capabilities: [...this.capabilities, ...(this.vision.includes(j.model) ? ['vision'] : [])],
              parameters: 'num_ctx 8192',
              details: {},
              ...this.cloudFields(j.model),
            }),
          );
        }
        if (req.url === '/api/ps') {
          this.psCalls++;
          if (this.ps === 'error') return res.writeHead(500).end('{"error":"boom"}');
          return res.end(
            JSON.stringify({ models: this.ps.map((name) => ({ name, model: name, size: 1, size_vram: 1 })) }),
          );
        }
        if (req.url !== '/api/chat') return res.writeHead(404).end();
        this.requests.push(j);
        const whole = j.messages.length;
        if (this.window && this.knowsTruncate && j.truncate === false && this.tokensOf(renderFake(j)) > this.window) {
          this.refused++;
          this.cut.push(0);
          return res
            .writeHead(400, { 'Content-Type': 'application/json' })
            .end(JSON.stringify({ error: 'the input length exceeds the context length' }));
        }
        if (this.window) {
          const first = j.messages.findIndex((m: { role: string }) => m.role !== 'system');
          while (this.tokensOf(renderFake(j)) > this.window && j.messages.length > first + 1)
            j.messages.splice(first, 1);
        }
        this.cut.push(whole - j.messages.length);
        const r = this.responder?.(j) ?? this.script.shift() ?? { content: 'done' };
        if (r.error)
          return res
            .writeHead(r.error.status, { 'Content-Type': 'application/json' })
            .end(JSON.stringify({ error: r.error.message }));
        res.on('close', () => {
          if (!res.writableEnded) this.aborted++;
        });
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
        if (r.hang) return; // never answers; the client must cancel
        const prompt = (this.thinkInTemplate ? `<think=${j.think}>` : '') + renderFake(j);
        const last = this.lastPrompt.get(j.model) ?? '';
        let common = 0;
        while (common < prompt.length && common < last.length && prompt[common] === last[common]) common++;
        this.lastPrompt.set(j.model, prompt);
        const send = async (field: 'thinking' | 'content', text: string) => {
          for (const w of text.split(/(?<= )/)) {
            if (!w) continue;
            if (r.delayMs) await new Promise((ok) => setTimeout(ok, r.delayMs));
            if (res.destroyed) return false;
            res.write(
              JSON.stringify({
                model: j.model,
                message: {
                  role: 'assistant',
                  content: field === 'content' ? w : '',
                  ...(field === 'thinking' ? { thinking: w } : {}),
                },
                done: false,
              }) + '\n',
            );
          }
          return true;
        };
        if (r.first && !(await send('content', r.first))) return;
        await r.until;
        if (r.thinking && !(await send('thinking', r.thinking))) return;
        if (!(await send('content', r.content ?? ''))) return;
        if (r.truncate) return res.end();
        if (r.streamError) return res.end(`${JSON.stringify({ error: r.streamError })}\n`);
        const promptTokens = this.tokensOf(prompt);
        const cached = Math.floor(common / 4);
        res.end(
          JSON.stringify({
            model: j.model,
            message: { role: 'assistant', content: '', tool_calls: r.tool_calls },
            done: true,
            done_reason: r.doneReason ?? 'stop',
            ...(this.reportsCounts
              ? { prompt_eval_count: promptTokens, eval_count: this.window ? this.tokensOf(r.content ?? '') : 10 }
              : {}),
            ...(this.reportCached ? { prompt_eval_cached_count: cached } : {}),
            prompt_eval_duration: Math.max(1, promptTokens - cached) * 1e6, // 1 ms per evaluated token
            eval_duration: 1e8,
            load_duration: (r.loadMs ?? 1) * 1e6,
          }) + '\n',
        );
      });
    });
    await new Promise<void>((ok) => this.server!.listen(0, '127.0.0.1', ok));
    this.host = `http://127.0.0.1:${(this.server!.address() as AddressInfo).port}`;
    return this;
  }

  private cloudFields = (model: string) =>
    this.cloud.includes(model) ? { remote_model: 'some:235b', remote_host: 'https://ollama.com:443' } : {};

  /** Forget every cached prompt, as a server does when it evicts its slots. */
  evict() {
    this.lastPrompt.clear();
  }

  /**
   * Resolves once the server has handled every request sent to it before this call. Await it before reset() between
   * tests: a turn that a test aborts can leave its request on the way, written by the client and not yet read here.
   * Handled after the next test has set its script, that request takes the test's first reply (#123: the model's
   * first edit never arrived, and the file it should have changed still read v1).
   *
   * It goes by order, not by a pause. Its own request opens a new connection, which the server accepts after every
   * connection opened before it, and client and server share one event loop, so the answer can't be read here until
   * the requests that came first have been handled.
   */
  idle(): Promise<void> {
    return new Promise((resolve, reject) => {
      // agent: false: a kept-alive connection is already accepted, so its request could be read before an older one.
      get(`${this.host}/idle`, { agent: false }, (res) => res.resume().on('end', resolve)).on('error', reject);
    });
  }

  reset() {
    this.script = [];
    this.requests = [];
    this.lastPrompt.clear();
    this.aborted = 0;
    this.responder = undefined;
    this.thinkInTemplate = false;
    this.ps = [];
    this.listing = undefined;
    this.psCalls = 0;
    this.reportsCounts = true;
    this.window = undefined;
    this.cut = [];
    this.refused = 0;
    this.knowsTruncate = true;
    this.tokensOf = fourToAToken;
    this.capabilities = ['completion', 'tools', 'thinking'];
    this.cloud = [];
    this.showing = undefined;
    this.stuck = [];
    this.unanswered = [];
    this.unloaded = [];
    this.vision = [];
  }

  close() {
    this.server?.closeAllConnections?.();
    this.server?.close();
  }
}
