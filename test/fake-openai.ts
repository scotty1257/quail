import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import type { Reply } from './fake-ollama';

/**
 * A fake OpenAI-compatible server. flavor 'llama' behaves like llama-server: reasoning_content deltas, a final
 * `timings` object with cache_n/prompt_n, and /tokenize, /apply-template, /props. flavor 'openai' behaves like a
 * hosted API: <think> tags inline and usage.prompt_tokens_details.cached_tokens.
 */
export class FakeOpenAI {
  script: Reply[] = [];
  requests: Record<string, unknown>[] = [];
  /** The headers of each chat request, in order (to check what auth was sent). */
  headers: IncomingHttpHeaders[] = [];
  aborted = 0;
  base = '';
  /** Answer /health as a server that is still loading its model (503), until it is set back. */
  loading = false;
  /**
   * Set to act as llama-server's router (`--models-dir`): /v1/models lists these with their load status, POST
   * /models/load loads one (unloading the rest, as `--models-max 1` does), /models/unload unloads one, /tokenize and /apply-template need a
   * `model` field and /props a `?model=` query, and chat refuses a model that isn't listed. `vision` gives an entry
   * `architecture.input_modalities` with "image" (the router lists it for a model whose folder has an mmproj) and its
   * /props `modalities.vision`. `flags` are more arguments its server runs with (`--ctx-size 65536`).
   */
  routerModels?: {
    id: string;
    status: string;
    path?: string;
    failed?: boolean;
    vision?: boolean;
    flags?: string[];
  }[];
  /**
   * Router: the `--models-preset` file it was started with. GET /v1/models?reload=1 reads it again: each model's
   * `flags` become those of `[*]` and its own section, and a loaded model whose flags changed is unloaded, as
   * llama.cpp 1.2.0 does. Unset, as for a server quail didn't start, a reload changes nothing.
   */
  presetFile?: string;
  /** Router: how many model lists asked for that. */
  reloads = 0;
  /** Router: a list that asks for it is answered, and the preset read, only once this settles. */
  holdReload?: Promise<void>;
  /** Router: the ids /props was asked about (`?model=`); on the real router each loads that model. */
  propsAsked: string[] = [];
  /** Not a router: what /props says in `modalities.vision` (left out when unset, as an older build does). */
  vision?: boolean;
  /** Router: the models POST /models/load was asked for, in order. */
  loads: string[] = [];
  /** Router: how long a load takes, asked for by POST /models/load or by a request for a model that isn't loaded. */
  loadDelayMs = 20;
  /** Router: the models POST /models/unload was asked for, in order. */
  unloads: string[] = [];
  /**
   * Router: how long a model takes to go after /models/unload answered. Until then it is listed as loaded, as
   * llama-server 1.2.0 lists it, and a request to it is refused as one that was being answered is (503).
   */
  unloadDelayMs = 0;
  /**
   * Router: what GET /slots?model= says. 'on': one slot, which is processing while a chat of that model is unanswered.
   * 'off': the 501 of a server started with --no-slots. 'other': JSON that is no list of slots. 'mute': nothing, ever.
   */
  slots: 'on' | 'off' | 'other' | 'mute' = 'on';
  /** Router: the chats being answered, by model. */
  private answering = new Map<string, number>();
  /** Router: the models on their way out. */
  private leaving = new Set<string>();
  /**
   * Router: when set, a load ends by count and not by the clock: after this many model lists have shown the model
   * as loading (0: before any list can). A test of what a poll sees must not depend on how fast the polls come.
   */
  loadPolls?: number;
  /**
   * Router: how many loads to answer with a 500 before taking one (Infinity: every one). By default the 500 is the
   * real router's when another model is still loading and `--models-max 1` leaves no room; `refusal` changes it.
   */
  refuseLoads = 0;
  refusal = 'model limit reached, try again later';
  /**
   * Router: how a load ends. 'failed': the model's server exits, as with a broken GGUF. 'unloaded': it goes back to
   * unloaded without failing, as when it finished loading and was evicted for another model meanwhile.
   */
  loadOutcome: 'loaded' | 'failed' | 'unloaded' = 'loaded';
  /**
   * Set to act as a llama-server started with `-m`: /v1/models lists this one model, without the `status` a router
   * gives each entry.
   */
  singleModel?: string;
  /**
   * Router: the `--slot-save-path` every model's server lists in its arguments. Slot saves write a small file there and
   * restores need one, as llama-server's do.
   */
  slotSavePath?: string;
  /** Answer some chat requests without consuming the script (a summary, say). */
  responder?: (body: Record<string, unknown>) => Reply | undefined;
  /**
   * The context window in tokens: a prompt that fills it is refused with llama-server's 400, and counted in
   * `refused`. `namesSizes` false leaves the counts out of the message, as older builds do.
   */
  window?: number;
  namesSizes = true;
  refused = 0;
  /** Characters the server counts to a token; fewer than 4 stand for dense text that quail underestimates. */
  charsPerToken = 4;
  /** Whether replies end with the usage chunk; a proxy that drops it, or an old server, reports no counts. */
  reportsUsage = true;
  /** The cached count to report for the tokens that were cached; undefined for a provider that doesn't say. */
  cachedCount: (cached: number) => number | undefined = (cached) => cached;
  /** Every POST /slots/<id>?action=… in order: the slot, the action, the body and how many chats came before it. */
  slotActions: { slot: string; action: string; body: Record<string, unknown>; chatsBefore: number }[] = [];
  /** Answer every slot action with this status and message (the server's 400 or 501), instead of doing it. */
  slotError?: { status: number; message: string };
  private server?: Server;
  private lastPrompt = '';
  /** Router: the loads that end by count (loadPolls), by model id: the lists still to show each one as loading. */
  private countedLoads = new Map<string, { listsLeft: number; finish: () => void }>();

  constructor(readonly flavor: 'llama' | 'openai') {}

  /** The "template": deterministic text for a request (what /apply-template returns). */
  static render(body: {
    messages: { role: string; content: unknown; reasoning_content?: string; tool_calls?: unknown }[];
    tools?: unknown;
  }): string {
    const msgs = body.messages
      .map(
        (m) =>
          `<|${m.role}|>${m.reasoning_content ? `<think>${m.reasoning_content}</think>` : ''}${typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '')}${m.tool_calls ? JSON.stringify(m.tool_calls) : ''}<|end|>`,
      )
      .join('');
    return `${body.tools ? `<tools>${JSON.stringify(body.tools)}</tools>` : ''}${msgs}<|assistant|>`;
  }

  /** `r` as a server that doesn't stream answers: the message in one piece, with the reason it ended and the usage. */
  private static wholeReply(r: Reply): object {
    if (r.body) return r.body;
    if (r.streamErrorValue !== undefined) return { error: r.streamErrorValue };
    const tool_calls = r.tool_calls?.map((call, i) => ({
      id: `c${i}`,
      type: 'function',
      function: { name: call.function.name, arguments: JSON.stringify(call.function.arguments) },
    }));
    const reasoning_details = r.reasoningDetails?.flat();
    const message = {
      role: 'assistant',
      content: r.content ?? null,
      ...(reasoning_details ? { reasoning_details } : {}),
      ...(tool_calls ? { tool_calls } : {}),
    };
    return {
      choices: [{ index: 0, message, finish_reason: r.doneReason ?? (tool_calls ? 'tool_calls' : 'stop') }],
      usage: { prompt_tokens: r.promptTokens ?? 100, completion_tokens: r.decodeTokens ?? 10, ...r.usage },
    };
  }

  /** Listen on `port` (0: any free one; a test that stops and restarts the server passes its old port). */
  async start(port = 0) {
    this.server = createServer((req, res) => {
      let raw = '';
      req.setEncoding('utf8'); // a character may be split between two chunks
      req.on('data', (c) => (raw += c));
      req.on('end', async () => {
        const body = raw ? JSON.parse(raw) : {};
        const json = (status: number, j: unknown) =>
          res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(j));
        const url = new URL(req.url ?? '/', 'http://x');
        if (url.pathname === '/health')
          return this.loading ? json(503, { error: { message: 'Loading model' } }) : json(200, { status: 'ok' });
        if (this.singleModel && url.pathname === '/v1/models')
          return json(200, {
            object: 'list',
            data: [{ id: this.singleModel, object: 'model', owned_by: 'llamacpp', meta: { n_ctx_train: 262144 } }],
          });
        if (url.searchParams.get('reload') === '1') await this.holdReload;
        if (/^\/(v1\/chat\/completions|slots\/\d+)$/.test(url.pathname)) {
          if (this.leaving.has(String(body.model)))
            return json(503, { error: { code: 503, message: 'server is shutting down', type: 'unavailable_error' } });
          await this.loadFor(body.model);
        }
        if (this.routerModels) {
          const routed = this.routerAnswer(url, body, json);
          if (routed !== undefined) return routed;
        }
        if (this.flavor === 'llama') {
          if (url.pathname === '/tokenize')
            return json(200, { tokens: [...String(body.content)].map((c) => c.charCodeAt(0)) });
          if (url.pathname === '/apply-template') return json(200, { prompt: FakeOpenAI.render(body) });
          if (url.pathname === '/props')
            return json(200, {
              default_generation_settings: { n_ctx: 8192 },
              chat_template: '{{ messages }}',
              build_info: 'b9999-fake',
              total_slots: 1,
              ...(this.vision !== undefined ? { modalities: { vision: this.vision, audio: false } } : {}),
            });
        }
        if (req.url !== '/v1/chat/completions') return json(404, { error: { message: 'not found' } });
        this.requests.push(body);
        this.headers.push(req.headers);
        this.answers(String(body.model), 1);
        res.on('close', () => this.answers(String(body.model), -1));
        const size = Math.ceil(FakeOpenAI.render(body).length / this.charsPerToken);
        if (this.window && size >= this.window) {
          this.refused++;
          const message = this.namesSizes
            ? `request (${size} tokens) exceeds the available context size (${this.window} tokens), try increasing it`
            : 'the request exceeds the available context size. try increasing the context size or enable context shift';
          return json(400, { error: { code: 400, message, type: 'exceed_context_size_error' } });
        }
        const r = this.responder?.(body) ?? this.script.shift() ?? { content: 'done' };
        if (r.error?.retryAfter !== undefined) res.setHeader('Retry-After', r.error.retryAfter);
        if (r.error) {
          const { status, message, metadata } = r.error;
          return json(status, { error: { message, ...(metadata ? { metadata } : {}) } });
        }
        if (r.dropConnection) return req.socket.destroy();
        res.on('close', () => {
          if (!res.writableEnded) this.aborted++;
        });
        res.writeHead(200, { 'Content-Type': r.whole === 'json' ? 'application/json' : 'text/event-stream' });
        if (r.hang) return;
        await r.until;
        const send = (j: object) => res.write(`data: ${JSON.stringify(j)}\n\n`);
        for (let k = 0; k < (r.keepAlive?.count ?? 0) && !res.destroyed; k++) {
          res.write(': OPENROUTER PROCESSING\n\n');
          await new Promise((ok) => setTimeout(ok, r.keepAlive?.everyMs));
        }
        if (r.reading) {
          res.flushHeaders();
          for (const report of body.return_progress ? r.reading.reports : []) {
            if (res.destroyed) return;
            const nothing = { finish_reason: null, index: 0, delta: { role: 'assistant', content: null } };
            send({ choices: [nothing], prompt_progress: report });
            await new Promise((ok) => setTimeout(ok, r.reading?.everyMs ?? 0));
          }
          if (r.reading.ends === 'hang') return;
          if (r.reading.ends === 'drop') return req.socket.destroy();
        }
        if (r.whole === 'json') return res.end(JSON.stringify(FakeOpenAI.wholeReply(r), null, 2));
        if (r.whole === 'event') {
          send(FakeOpenAI.wholeReply(r));
          return res.end('data: [DONE]\n\n');
        }
        const words = (text: string) => text.split(/(?<= )/).filter(Boolean);
        const pause = () => (r.delayMs ? new Promise((ok) => setTimeout(ok, r.delayMs)) : undefined);
        if (r.thinking) {
          // llama-server splits reasoning out; hosted open models usually stream it inline in <think> tags.
          const parts =
            this.flavor === 'llama' ? words(r.thinking) : ['<thi', 'nk>', ...words(r.thinking), '</th', 'ink>'];
          for (const w of parts) {
            await pause();
            if (res.destroyed) return;
            send({ choices: [{ delta: this.flavor === 'llama' ? { reasoning_content: w } : { content: w } }] });
          }
        }
        for (const reasoning_details of r.reasoningDetails ?? []) {
          const said = (reasoning_details as { text?: string; summary?: string }[]).map((d) => d?.text ?? d?.summary);
          send({ choices: [{ delta: { reasoning: said.join(''), reasoning_details } }] });
        }
        for (const w of words(r.content ?? '')) {
          await pause();
          if (res.destroyed) return;
          send({ choices: [r.whole === 'pieces' ? { message: { content: w } } : { delta: { content: w } }] });
        }
        const calls = r.tool_calls ?? [];
        let room = r.honorMaxTokens && body.max_tokens ? body.max_tokens * 4 : Number.POSITIVE_INFINITY;
        let hitLimit = false;
        for (const [i, tc] of calls.entries()) {
          const cut = i === calls.length - 1 ? r.cutArguments : undefined;
          const whole = cut ?? JSON.stringify(tc.function.arguments);
          const args = whole.slice(0, room);
          room -= args.length;
          hitLimit ||= args.length < whole.length;
          const n = r.argChunk ? Math.max(1, Math.ceil(args.length / r.argChunk)) : r.toolDelayMs ? 8 : 2;
          const size = Math.ceil(args.length / n);
          for (let k = 0; k < n; k++) {
            if (k && r.toolDelayMs) await new Promise((ok) => setTimeout(ok, r.toolDelayMs));
            if (res.destroyed) return;
            const piece = args.slice(k * size, (k + 1) * size);
            send({
              choices: [
                {
                  delta: {
                    tool_calls: [
                      k
                        ? { index: i, function: { arguments: piece } }
                        : { index: i, id: `c${i}`, function: { name: tc.function.name, arguments: piece } },
                    ],
                  },
                },
              ],
            });
          }
        }
        if (r.truncate) return res.end(r.cutLine ? 'data: {"choices":[{"del' : ''); // no finish_reason, usage or [DONE]
        if (r.streamError || r.streamErrorValue !== undefined) {
          const ended = r.errorFinishes ? { choices: [{ delta: { content: '' }, finish_reason: 'error' }] } : {};
          send({ error: r.streamErrorValue ?? { message: r.streamError }, ...ended });
          return res.end('data: [DONE]\n\n');
        }
        // finish_reason null, as some servers send it when [DONE] alone ends the stream.
        const finish =
          r.sseEnd === 'no-finish' || r.sseEnd === 'done-no-newline'
            ? null
            : hitLimit
              ? 'length'
              : (r.doneReason ?? (this.flavor === 'llama' && r.tool_calls ? 'tool_calls' : 'stop'));
        if (r.whole === 'after') send(FakeOpenAI.wholeReply(r));
        const prompt = FakeOpenAI.render(body);
        let common = 0;
        while (common < prompt.length && common < this.lastPrompt.length && prompt[common] === this.lastPrompt[common])
          common++;
        this.lastPrompt = prompt;
        const promptTokens = r.promptTokens ?? Math.ceil(prompt.length / this.charsPerToken);
        const cached = Math.min(Math.floor(common / this.charsPerToken), promptTokens);
        const decodeTokens = r.decodeTokens ?? 10;
        if (this.flavor === 'llama')
          send({
            choices: [{ delta: {}, finish_reason: finish }],
            timings: {
              cache_n: cached,
              prompt_n: promptTokens - cached,
              prompt_ms: promptTokens - cached,
              predicted_n: decodeTokens,
              predicted_ms: 100,
            },
          });
        else send({ choices: [{ delta: {}, finish_reason: finish }] });
        if (this.reportsUsage)
          send({
            choices: [],
            usage: {
              prompt_tokens: promptTokens,
              completion_tokens: decodeTokens,
              ...(this.flavor === 'openai'
                ? { prompt_tokens_details: { cached_tokens: this.cachedCount(cached) } }
                : {}),
              ...r.usage,
            },
          });
        if (r.sseEnd === 'no-done') return res.end();
        res.end(r.sseEnd === 'done-no-newline' ? 'data: [DONE]' : 'data: [DONE]\n\n');
      });
    });
    await new Promise<void>((ok) => this.server!.listen(port, '127.0.0.1', ok));
    this.base = `http://127.0.0.1:${(this.server!.address() as AddressInfo).port}`;
    return this;
  }

  /**
   * The router's own answers, or undefined to carry on as the model's server. Its errors are the real router's
   * (llama.cpp b12977): 400 "model name is missing from the request", 400 "model '<id>' not found".
   */
  private routerAnswer(url: URL, body: Record<string, unknown>, json: (status: number, j: unknown) => void) {
    const models = this.routerModels!;
    const error = (status: number, message: string) => json(status, { error: { code: status, message } });
    if (url.pathname === '/v1/models' || url.pathname === '/models') {
      if (url.searchParams.get('reload') === '1') this.readPresetAgain();
      const answered = json(200, {
        object: 'list',
        data: models.map((m) => ({
          id: m.id,
          object: 'model',
          status: {
            value: m.status,
            ...(m.failed ? { failed: true, exit_code: 1 } : {}),
            args: [
              'llama-server',
              '--port',
              '0',
              ...(this.slotSavePath ? ['--slot-save-path', this.slotSavePath] : []),
              ...(m.path ? ['--model', m.path] : []),
              ...(m.flags ?? []),
            ],
          },
          architecture: { input_modalities: m.vision ? ['text', 'image'] : ['text'], output_modalities: ['text'] },
        })),
      });
      // This list showed the loads in progress: those waiting on a count of lists (loadPolls) are one nearer done.
      for (const [id, load] of this.countedLoads) {
        if (--load.listsLeft > 0) continue;
        this.countedLoads.delete(id);
        load.finish();
      }
      return answered;
    }
    if (url.pathname === '/models/load') {
      const m = models.find((x) => x.id === body.model);
      if (!m) return error(404, 'File Not Found');
      if (m.status === 'loaded') return error(400, 'model is already running');
      if (this.refuseLoads > 0) {
        this.refuseLoads--;
        return error(500, this.refusal);
      }
      this.loads.push(m.id);
      for (const other of models) if (other.status === 'loaded') other.status = 'unloaded';
      m.status = 'loading';
      const finish = () => {
        m.status = this.loadOutcome === 'loaded' ? 'loaded' : 'unloaded';
        m.failed = this.loadOutcome === 'failed';
      };
      if (this.loadPolls === undefined) setTimeout(finish, this.loadDelayMs);
      else if (this.loadPolls > 0) this.countedLoads.set(m.id, { listsLeft: this.loadPolls, finish });
      else finish();
      return json(200, { success: true });
    }
    if (url.pathname === '/models/unload') {
      this.unloads.push(String(body.model));
      this.unloadSoon(String(body.model));
      return json(200, { success: true });
    }
    if (url.pathname === '/slots') return this.slotsAnswer(url, error, json);
    const slot = /^\/slots\/(\d+)$/.exec(url.pathname);
    if (slot) return this.slotAnswer(slot[1], url, body, error, json);
    if (url.pathname === '/props' && !url.searchParams.get('model'))
      return json(200, { role: 'router', max_instances: 1, default_generation_settings: { params: null, n_ctx: 0 } });
    const named = url.pathname === '/props' ? url.searchParams.get('model') : body.model;
    if (url.pathname === '/props' && typeof named === 'string') this.propsAsked.push(named);
    // Each model's own server has its own chat template.
    if (url.pathname === '/props' && models.some((m) => m.id === named))
      return json(200, {
        default_generation_settings: { n_ctx: 8192 },
        chat_template: `{{ messages }} {# ${named} #}`,
        build_info: 'b9999-fake',
        total_slots: 1,
        modalities: { vision: !!models.find((m) => m.id === named)?.vision, audio: false },
      });
    if (url.pathname === '/tokenize' || url.pathname === '/apply-template' || url.pathname === '/v1/chat/completions') {
      if (!named) return error(400, 'model name is missing from the request');
      if (!models.some((m) => m.id === named)) return error(400, `model '${named}' not found`);
    }
    return undefined;
  }

  /**
   * Router: a chat or slot request for a model that isn't loaded waits while it loads in place of the one that was,
   * as with `--models-max 1`, and finds nothing of its conversation in the cache.
   */
  private async loadFor(id: unknown) {
    const m = this.routerModels?.find((x) => x.id === id);
    if (!m || m.status === 'loaded') return;
    for (const other of this.routerModels ?? []) if (other.status === 'loaded') other.status = 'unloaded';
    m.status = 'loading';
    await new Promise((ok) => setTimeout(ok, this.loadDelayMs));
    m.status = 'loaded';
    this.lastPrompt = '';
  }

  /** Router: `id` goes out of memory, `unloadDelayMs` from now. */
  private unloadSoon(id: string) {
    const m = this.routerModels?.find((x) => x.id === id);
    if (!m) return;
    if (!this.unloadDelayMs) {
      m.status = 'unloaded';
      return;
    }
    this.leaving.add(id);
    setTimeout(() => {
      m.status = 'unloaded';
      this.leaving.delete(id);
    }, this.unloadDelayMs);
  }

  /** The router reading its preset file again (`presetFile`). */
  private readPresetAgain() {
    this.reloads++;
    if (!this.presetFile) return;
    const sections = new Map<string, [string, string][]>();
    let at = '';
    for (const line of readFileSync(this.presetFile, 'utf8').split('\n')) {
      const header = /^\[(.*)\]$/.exec(line)?.[1];
      if (header !== undefined) sections.set((at = header), []);
      const pair = /^([^=]+?) = (.*)$/.exec(line);
      if (pair) sections.get(at)?.push([`--${pair[1]}`, pair[2]]);
    }
    for (const m of this.routerModels ?? []) {
      const flags = [...new Map([...(sections.get('*') ?? []), ...(sections.get(m.id) ?? [])])].flat();
      if (m.status === 'loaded' && flags.join(' ') !== (m.flags ?? []).join(' ')) m.status = 'unloaded';
      m.flags = flags;
    }
  }

  private answers(id: string, change: 1 | -1) {
    this.answering.set(id, (this.answering.get(id) ?? 0) + change);
  }

  /** GET /slots through the router. Without autoload=false it loads the model first, as llama.cpp 1.2.0 does. */
  private slotsAnswer(url: URL, error: (status: number, m: string) => void, json: (s: number, j: unknown) => void) {
    const id = url.searchParams.get('model');
    const m = this.routerModels?.find((x) => x.id === id);
    if (!m) return error(400, 'model name is missing from the request');
    if (m.status !== 'loaded') {
      if (url.searchParams.get('autoload') === 'false') return error(400, 'model is not loaded');
      m.status = 'loaded';
    }
    if (this.slots === 'mute') return null;
    if (this.slots === 'off') return error(501, 'This server does not support slots endpoint. Start it with `--slots`');
    if (this.slots === 'other') return json(200, { is_processing: true });
    return json(200, [{ id: 0, n_ctx: 8192, is_processing: (this.answering.get(m.id) ?? 0) > 0 }]);
  }

  /** A slot action through the router: it needs the model named in the body, as llama.cpp 1.2.0's does. */
  private slotAnswer(
    slot: string,
    url: URL,
    body: Record<string, unknown>,
    error: (status: number, message: string) => void,
    json: (status: number, j: unknown) => void,
  ) {
    const action = url.searchParams.get('action') ?? '';
    this.slotActions.push({ slot, action, body, chatsBefore: this.requests.length });
    if (typeof body.model !== 'string') return error(400, 'model name is missing from the request');
    if (this.slotError) return error(this.slotError.status, this.slotError.message);
    if (!this.slotSavePath) return error(501, 'This server does not support slots action.');
    const path = join(this.slotSavePath, String(body.filename));
    if (action === 'save') {
      writeFileSync(path, 'kv');
      return json(200, { id_slot: Number(slot), filename: body.filename, n_saved: 42 });
    }
    if (action === 'restore') {
      if (!existsSync(path))
        return error(400, 'Unable to restore slot: No available space in KV cache or invalid slot save file');
      return json(200, { id_slot: Number(slot), filename: body.filename, n_restored: 42 });
    }
    return error(400, 'Invalid action');
  }

  /** Its server ended and was started again: nothing of a conversation is in its cache. */
  forgetCache() {
    this.lastPrompt = '';
  }

  reset() {
    this.script = [];
    this.responder = undefined;
    this.window = undefined;
    this.namesSizes = true;
    this.refused = 0;
    this.charsPerToken = 4;
    this.reportsUsage = true;
    this.cachedCount = (cached) => cached;
    this.slotActions = [];
    this.slotError = undefined;
    this.requests = [];
    this.headers = [];
    this.aborted = 0;
    this.lastPrompt = '';
    this.loads = [];
    this.propsAsked = [];
    this.presetFile = undefined;
    this.reloads = 0;
    this.holdReload = undefined;
    this.unloads = [];
    this.unloadDelayMs = 0;
    this.leaving.clear();
    this.slots = 'on';
    this.answering.clear();
  }

  close() {
    this.server?.closeAllConnections?.();
    this.server?.close();
  }
}
