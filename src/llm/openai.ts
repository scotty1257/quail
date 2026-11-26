import type { Message, Tool, ToolCall } from 'ollama';
import type { RemoteModel } from './providers';

/** Minimal OpenAI-compatible chat client (OpenRouter, Nous Portal, …) speaking quail's Ollama-shaped messages. */

export class RemoteError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

function headers(r: RemoteModel): Record<string, string> {
  if (!r.apiKey) throw new Error(`No API key for ${r.provider}. Set one with \`${r.keyHint}\` (see quail models).`);
  return { 'Content-Type': 'application/json', Authorization: `Bearer ${r.apiKey}`, ...r.headers };
}

function mime(b64: string): string {
  if (b64.startsWith('/9j/')) return 'image/jpeg';
  if (b64.startsWith('R0lG')) return 'image/gif';
  if (b64.startsWith('UklG')) return 'image/webp';
  return 'image/png';
}

/** Ollama messages → OpenAI messages. Ollama has no tool-call ids, so we assign them and pair tool results in order. */
export function toOpenAIMessages(msgs: Message[]): unknown[] {
  const out: unknown[] = [];
  let pending: string[] = [];
  let n = 0;
  for (const m of msgs) {
    if (m.role === 'assistant') {
      const msg: Record<string, unknown> = { role: 'assistant', content: m.content || (m.tool_calls?.length ? null : '') };
      pending = [];
      if (m.tool_calls?.length)
        msg.tool_calls = m.tool_calls.map((tc) => {
          const id = `call_${n++}`;
          pending.push(id);
          return { id, type: 'function', function: { name: tc.function.name, arguments: JSON.stringify(tc.function.arguments ?? {}) } };
        });
      out.push(msg);
    } else if (m.role === 'tool') {
      out.push({ role: 'tool', tool_call_id: pending.shift() ?? `call_${n++}`, content: m.content });
    } else if (m.images?.length) {
      const imgs = m.images.map((i) => (typeof i === 'string' ? i : Buffer.from(i).toString('base64')));
      out.push({ role: m.role, content: [{ type: 'text', text: m.content }, ...imgs.map((b) => ({ type: 'image_url', image_url: { url: `data:${mime(b)};base64,${b}` } }))] });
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
      if (!flush) for (let k = Math.min(tag.length - 1, this.buf.length); k > 0; k--) if (tag.startsWith(this.buf.slice(-k))) { keep = k; break; }
      const emit = this.buf.slice(0, this.buf.length - keep);
      this.buf = this.buf.slice(this.buf.length - keep);
      if (this.inThink) thinking += emit;
      else text += emit;
      return { text, thinking };
    }
  }
}

export interface RemoteChat {
  messages: Message[];
  tools?: Tool[];
  think?: boolean;
  temperature?: number;
  format?: object;
  signal?: AbortSignal;
}

export type RemoteEvent =
  | { type: 'thinking'; text: string }
  | { type: 'text'; text: string }
  | { type: 'done'; content: string; thinking: string; toolCalls: ToolCall[]; promptTokens: number; evalTokens: number; firstTokenAt: number };

async function fail(res: Response, r: RemoteModel): Promise<never> {
  const body = await res.text().catch(() => '');
  let msg = body;
  try {
    const j = JSON.parse(body) as { error?: { message?: string } | string; message?: string };
    msg = (typeof j.error === 'string' ? j.error : j.error?.message) ?? j.message ?? body;
  } catch {}
  if (res.status === 401 || res.status === 403) msg = `${msg || 'unauthorized'} — check your ${r.provider} key (${r.keyHint})`;
  throw new RemoteError(`${r.provider} ${res.status}: ${msg.slice(0, 400)}`, res.status);
}

export async function* remoteChat(r: RemoteModel, o: RemoteChat): AsyncGenerator<RemoteEvent> {
  const body: Record<string, unknown> = {
    ...r.body,
    model: r.id,
    messages: toOpenAIMessages(o.messages),
    stream: true,
    stream_options: { include_usage: true },
  };
  if (o.tools?.length) body.tools = o.tools;
  if (o.temperature !== undefined) body.temperature = o.temperature;
  if (o.format) body.response_format = { type: 'json_schema', json_schema: { name: 'output', schema: o.format } };
  if (o.think && r.provider === 'openrouter') body.reasoning = { enabled: true };

  const res = await fetch(`${r.baseUrl}/chat/completions`, { method: 'POST', headers: headers(r), body: JSON.stringify(body), signal: o.signal });
  if (!res.ok || !res.body) await fail(res, r);

  const split = new ThinkSplitter();
  const calls: { id?: string; name: string; args: string }[] = [];
  let content = '';
  let thinking = '';
  let promptTokens = 0;
  let evalTokens = 0;
  let firstTokenAt = 0;
  const decoder = new TextDecoder();
  let pending = '';

  const handle = function* (data: string): Generator<RemoteEvent> {
    const j = JSON.parse(data) as {
      error?: { message?: string };
      usage?: { prompt_tokens?: number; completion_tokens?: number };
      choices?: { delta?: { content?: string | null; reasoning?: string | null; reasoning_content?: string | null; tool_calls?: { index?: number; id?: string; function?: { name?: string; arguments?: string } }[] } }[];
    };
    if (j.error) throw new RemoteError(`${r.provider}: ${j.error.message ?? 'stream error'}`, 500);
    if (j.usage) {
      promptTokens = j.usage.prompt_tokens ?? promptTokens;
      evalTokens = j.usage.completion_tokens ?? evalTokens;
    }
    const d = j.choices?.[0]?.delta;
    if (!d) return;
    if (!firstTokenAt && (d.content || d.reasoning || d.reasoning_content || d.tool_calls)) firstTokenAt = Date.now();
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
  yield { type: 'done', content, thinking, toolCalls, promptTokens, evalTokens, firstTokenAt };
}

export async function remoteEmbed(r: RemoteModel, input: string[]): Promise<number[][] | undefined> {
  try {
    const res = await fetch(`${r.baseUrl}/embeddings`, { method: 'POST', headers: headers(r), body: JSON.stringify({ model: r.id, input }) });
    if (!res.ok) return undefined;
    const j = (await res.json()) as { data: { embedding: number[]; index: number }[] };
    return [...j.data].sort((a, b) => a.index - b.index).map((d) => d.embedding);
  } catch {
    return undefined;
  }
}
