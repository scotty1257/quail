import type { Message, ToolCall } from 'ollama';
import {
  abortError,
  type Backend,
  BackendError,
  type BackendEvent,
  type Capabilities,
  type ChatRequest,
  isAbort,
  NO_CAPS,
  reasoningShare,
} from './backend';
import type { RemoteModel } from './providers';

/** OpenAI-compatible chat (OpenRouter, Nous Portal, vLLM, LM Studio, llama-server…) speaking quail's Ollama-shaped messages. */

/** @deprecated kept for callers that match on it; new code checks BackendError.kind. */
export class RemoteError extends BackendError {
  constructor(message: string, status: number) {
    super(
      message,
      status === 401 || status === 403
        ? 'auth'
        : status === 404
          ? 'model_not_found'
          : status < 500
            ? 'bad_request'
            : 'server',
      status,
    );
  }
}

function headers(r: RemoteModel): Record<string, string> {
  if (!r.apiKey && r.kind !== 'llama-server')
    throw new BackendError(`No API key for ${r.provider}. Set one with \`${r.keyHint}\` (see quail models).`, 'auth');
  return {
    'Content-Type': 'application/json',
    ...(r.apiKey ? { Authorization: `Bearer ${r.apiKey}` } : {}),
    ...r.headers,
  };
}

function mime(b64: string): string {
  if (b64.startsWith('/9j/')) return 'image/jpeg';
  if (b64.startsWith('R0lG')) return 'image/gif';
  if (b64.startsWith('UklG')) return 'image/webp';
  return 'image/png';
}

/**
 * Ollama messages → OpenAI messages. Ollama has no tool-call ids, so we assign them and pair tool results in order.
 * Arguments are serialized in the order the model produced them: templates render them in that order, so
 * reordering would change bytes the server already has cached.
 */
export function toOpenAIMessages(msgs: Message[], o: { reasoning?: boolean } = {}): unknown[] {
  const out: unknown[] = [];
  let pending: string[] = [];
  let n = 0;
  for (const m of msgs) {
    if (m.role === 'assistant') {
      const msg: Record<string, unknown> = {
        role: 'assistant',
        content: m.content || (m.tool_calls?.length ? null : ''),
      };
      if (o.reasoning && m.thinking) msg.reasoning_content = m.thinking;
      pending = [];
      if (m.tool_calls?.length)
        msg.tool_calls = m.tool_calls.map((tc) => {
          const id = `call_${n++}`;
          pending.push(id);
          const args = tc.function.arguments as unknown;
          return {
            id,
            type: 'function',
            function: {
              name: tc.function.name,
              arguments: typeof args === 'string' ? args : JSON.stringify(args ?? {}),
            },
          };
        });
      out.push(msg);
    } else if (m.role === 'tool') {
      out.push({ role: 'tool', tool_call_id: pending.shift() ?? `call_${n++}`, content: m.content });
    } else if (m.images?.length) {
      const imgs = m.images.map((i) => (typeof i === 'string' ? i : Buffer.from(i).toString('base64')));
      out.push({
        role: m.role,
        content: [
          { type: 'text', text: m.content },
          ...imgs.map((b) => ({ type: 'image_url', image_url: { url: `data:${mime(b)};base64,${b}` } })),
        ],
      });
    } else out.push({ role: m.role, content: m.content });
  }
  return out;
}

/** Splits `<think>…</think>` out of streamed content (Hermes and other open models reason inline). */
export class ThinkSplitter {
  private buf = '';
  private inThink = false;
  push(chunk: string, flush = false): { text: string; thinking: string } {
    this.buf += chunk;
    let text = '';
    let thinking = '';
    for (;;) {
      const tag = this.inThink ? '</think>' : '<think>';
      const at = this.buf.indexOf(tag);
      if (at >= 0) {
        if (this.inThink) thinking += this.buf.slice(0, at);
        else text += this.buf.slice(0, at);
        this.buf = this.buf.slice(at + tag.length);
        this.inThink = !this.inThink;
        continue;
      }
      // Hold back a tail that could be the start of a tag split across chunks.
      let keep = 0;
      if (!flush)
        for (let k = Math.min(tag.length - 1, this.buf.length); k > 0; k--)
          if (tag.startsWith(this.buf.slice(-k))) {
            keep = k;
            break;
          }
      const emit = this.buf.slice(0, this.buf.length - keep);
      this.buf = this.buf.slice(this.buf.length - keep);
      if (this.inThink) thinking += emit;
      else text += emit;
      return { text, thinking };
    }
  }
}

async function fail(res: Response, r: RemoteModel): Promise<never> {
  const body = await res.text().catch(() => '');
  let msg = body;
  try {
    const j = JSON.parse(body) as { error?: { message?: string } | string; message?: string };
    msg = (typeof j.error === 'string' ? j.error : j.error?.message) ?? j.message ?? body;
  } catch {}
  if (res.status === 401 || res.status === 403)
    msg = `${msg || 'unauthorized'} — check your ${r.provider} key (${r.keyHint})`;
  const err = new RemoteError(`${r.provider} ${res.status}: ${msg.slice(0, 400)}`, res.status);
  // OpenRouter: "No endpoints found that support tool use"
  if (res.status >= 400 && res.status < 500 && /tool/i.test(msg))
    throw new BackendError(err.message, 'no_tools', res.status);
  if (res.status >= 400 && res.status < 500 && /think|reasoning/i.test(msg) && !/context/i.test(msg))
    throw new BackendError(err.message, 'no_think', res.status);
  throw err;
}

/** llama-server's per-request counters (final chunk). */
export interface LlamaTimings {
  cache_n?: number;
  prompt_n?: number;
  prompt_ms?: number;
  predicted_n?: number;
  predicted_ms?: number;
  draft_n?: number;
  draft_n_accepted?: number;
}

export class OpenAIBackend implements Backend {
  readonly name: string = 'openai';
  readonly caps: Capabilities = { ...NO_CAPS };

  constructor(readonly remote: RemoteModel) {}

  protected body(req: ChatRequest): Record<string, unknown> {
    const r = this.remote;
    const body: Record<string, unknown> = {
      ...r.body,
      model: req.model,
      messages: toOpenAIMessages(req.messages, { reasoning: req.replayThinking }),
      stream: true,
      stream_options: { include_usage: true },
    };
    if (req.tools?.length) body.tools = req.tools;
    if (req.temperature !== undefined) body.temperature = req.temperature;
    if (req.maxTokens !== undefined) body.max_tokens = req.maxTokens;
    if (req.format) body.response_format = { type: 'json_schema', json_schema: { name: 'output', schema: req.format } };
    if (req.think && r.provider === 'openrouter')
      body.reasoning = typeof req.think === 'string' ? { effort: req.think } : { enabled: true };
    return body;
  }

  protected url(): string {
    return `${this.remote.baseUrl}/chat/completions`;
  }

  async *chat(req: ChatRequest): AsyncGenerator<BackendEvent> {
    const r = this.remote;
    const started = Date.now();
    if (req.signal?.aborted) throw abortError();
    let res: Response;
    try {
      res = await fetch(this.url(), {
        method: 'POST',
        headers: headers(r),
        body: JSON.stringify(this.body(req)),
        signal: req.signal,
      });
    } catch (e) {
      if (isAbort(e, req.signal)) throw abortError();
      if (e instanceof BackendError) throw e;
      throw new BackendError(`Can't reach ${r.provider} at ${r.baseUrl}.`, 'unavailable');
    }
    if (!res.ok || !res.body) await fail(res, r);

    const split = new ThinkSplitter();
    const calls: { id?: string; name: string; args: string }[] = [];
    let content = '';
    let thinking = '';
    let usage: {
      prompt_tokens?: number;
      completion_tokens?: number;
      prompt_tokens_details?: { cached_tokens?: number };
      completion_tokens_details?: { reasoning_tokens?: number };
    } = {};
    let timings: LlamaTimings | undefined;
    let finish: string | undefined;
    let ttft = 0;
    const decoder = new TextDecoder();
    let pending = '';

    const handle = function* (data: string): Generator<BackendEvent> {
      const j = JSON.parse(data) as {
        error?: { message?: string };
        usage?: typeof usage;
        timings?: LlamaTimings;
        choices?: {
          finish_reason?: string | null;
          delta?: {
            content?: string | null;
            reasoning?: string | null;
            reasoning_content?: string | null;
            tool_calls?: { index?: number; id?: string; function?: { name?: string; arguments?: string } }[];
          };
        }[];
      };
      if (j.error) throw new BackendError(`${r.provider}: ${j.error.message ?? 'stream error'}`, 'server', 500);
      if (j.usage) usage = { ...usage, ...j.usage };
      if (j.timings) timings = j.timings;
      const choice = j.choices?.[0];
      if (choice?.finish_reason) finish = choice.finish_reason;
      const d = choice?.delta;
      if (!d) return;
      if (!ttft && (d.content || d.reasoning || d.reasoning_content || d.tool_calls)) ttft = Date.now() - started;
      const reasoning = d.reasoning ?? d.reasoning_content;
      if (reasoning) {
        thinking += reasoning;
        yield { type: 'thinking', text: reasoning };
      }
      if (d.content) {
        const s = split.push(d.content);
        if (s.thinking) {
          thinking += s.thinking;
          yield { type: 'thinking', text: s.thinking };
        }
        if (s.text) {
          content += s.text;
          yield { type: 'text', text: s.text };
        }
      }
      for (const tc of d.tool_calls ?? []) {
        const i = tc.index ?? calls.length;
        calls[i] ??= { name: '', args: '' };
        if (tc.id) calls[i].id = tc.id;
        if (tc.function?.name) calls[i].name += tc.function.name;
        if (tc.function?.arguments) calls[i].args += tc.function.arguments;
      }
    };

    const reader = res.body!.getReader();
    const onAbort = () => void reader.cancel().catch(() => {});
    req.signal?.addEventListener('abort', onAbort, { once: true });
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        pending += decoder.decode(value, { stream: true });
        const lines = pending.split('\n');
        pending = lines.pop() ?? '';
        for (const line of lines) {
          const t = line.trim();
          if (!t.startsWith('data:')) continue; // blank lines and ": keep-alive" comments
          const data = t.slice(5).trim();
          if (data === '[DONE]') continue;
          yield* handle(data);
        }
      }
    } catch (e) {
      if (isAbort(e, req.signal)) throw abortError();
      throw e;
    } finally {
      req.signal?.removeEventListener('abort', onAbort);
    }
    if (req.signal?.aborted) throw abortError();
    const tail = split.push('', true);
    if (tail.thinking) thinking += tail.thinking;
    if (tail.text) {
      content += tail.text;
      yield { type: 'text', text: tail.text };
    }

    const toolCalls: ToolCall[] = calls
      .filter((c) => c?.name)
      .map((c) => {
        let args: Record<string, unknown> = {};
        try {
          args = c.args ? JSON.parse(c.args) : {};
        } catch {}
        return { function: { name: c.name, arguments: args } };
      });

    const wallMs = Date.now() - started;
    const decodeTokens = timings?.predicted_n ?? usage.completion_tokens ?? 0;
    const reasoningReported = usage.completion_tokens_details?.reasoning_tokens;
    const base = {
      backend: this.name,
      decodeTokens,
      reasoningTokens: reasoningReported ?? reasoningShare(decodeTokens, thinking, content, toolCalls),
      loadMs: 0,
      reloaded: false,
      wallMs,
      ttftMs: ttft || wallMs,
      doneReason: finish,
    };
    if (timings) {
      // llama-server: prompt_n is what it evaluated, cache_n what it reused.
      const cached = timings.cache_n ?? 0;
      const evaluated = timings.prompt_n ?? 0;
      yield {
        type: 'done',
        content,
        thinking,
        toolCalls,
        metrics: {
          ...base,
          promptTokens: cached + evaluated,
          cachedTokens: cached,
          cachedEstimated: false,
          evaluatedTokens: evaluated,
          prefillMs: timings.prompt_ms ?? 0,
          decodeMs: timings.predicted_ms ?? 0,
          ...(timings.draft_n !== undefined
            ? { draftProposed: timings.draft_n, draftAccepted: timings.draft_n_accepted ?? 0 }
            : {}),
        },
      };
      return;
    }
    const promptTokens = usage.prompt_tokens ?? 0;
    const cached = usage.prompt_tokens_details?.cached_tokens;
    const decodeMs = ttft ? wallMs - ttft : 0;
    yield {
      type: 'done',
      content,
      thinking,
      toolCalls,
      metrics: {
        ...base,
        promptTokens,
        cachedTokens: cached ?? 0,
        cachedEstimated: cached === undefined,
        evaluatedTokens: promptTokens - (cached ?? 0),
        prefillMs: ttft, // a hosted API only lets us see time to first token
        decodeMs,
      },
    };
  }
}

export async function remoteEmbed(r: RemoteModel, input: string[]): Promise<number[][] | undefined> {
  try {
    const res = await fetch(`${r.baseUrl}/embeddings`, {
      method: 'POST',
      headers: headers(r),
      body: JSON.stringify({ model: r.id, input }),
    });
    if (!res.ok) return undefined;
    const j = (await res.json()) as { data: { embedding: number[]; index: number }[] };
    return [...j.data].sort((a, b) => a.index - b.index).map((d) => d.embedding);
  } catch {
    return undefined;
  }
}
