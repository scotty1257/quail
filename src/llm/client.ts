import { Ollama, type Message, type Tool, type ToolCall } from 'ollama';
import { extractEditBlocks, extractToolCalls } from './toolparse';
import { remoteChat, remoteEmbed, RemoteError } from './openai';
import { remoteModel, type RemoteModel } from './providers';

export type { Message, Tool, ToolCall };

export interface Stats {
  promptTokens: number;
  evalTokens: number;
  tokensPerSec: number;
  seconds: number;
}

export type StreamEvent =
  | { type: 'thinking'; text: string }
  | { type: 'text'; text: string }
  | { type: 'done'; message: Message; stats: Stats };

export interface ChatOptions {
  model: string;
  messages: Message[];
  tools?: Tool[];
  think?: boolean;
  numCtx: number;
  keepAlive?: string;
  temperature?: number;
  format?: object;
  signal?: AbortSignal;
}

export class OllamaUnavailable extends Error {}

let client: Ollama | undefined;
let clientHost = '';
export function ollama(host: string): Ollama {
  if (!client || clientHost !== host) {
    client = new Ollama({ host });
    clientHost = host;
  }
  return client;
}

/** Models that rejected a feature this process; we stop sending it. */
const noThink = new Set<string>();
const noTools = new Set<string>();

function friendly(e: unknown, host: string): Error {
  const msg = (e as Error)?.message ?? String(e);
  if (/ECONNREFUSED|fetch failed|ENOTFOUND/i.test(msg) || (e as { cause?: { code?: string } })?.cause?.code === 'ECONNREFUSED')
    return new OllamaUnavailable(`Can't reach Ollama at ${host}. Start it with \`ollama serve\` (or open the Ollama app).`);
  if (/not found/i.test(msg) && /model/i.test(msg)) return new Error(`${msg} — try \`ollama pull <model>\` or /model.`);
  return e instanceof Error ? e : new Error(msg);
}

export async function* chatStream(host: string, o: ChatOptions): AsyncGenerator<StreamEvent> {
  const remote = remoteModel(o.model);
  if (remote) return yield* chatRemote(remote, o);
  const api = ollama(host);
  const useThink = o.think !== undefined && !noThink.has(o.model) ? o.think : undefined;
  const useTools = o.tools?.length && !noTools.has(o.model) ? o.tools : undefined;

  let stream;
  try {
    stream = await api.chat({
      model: o.model,
      messages: o.messages,
      tools: useTools,
      think: useThink,
      format: o.format,
      stream: true,
      keep_alive: o.keepAlive,
      options: { num_ctx: o.numCtx, ...(o.temperature !== undefined ? { temperature: o.temperature } : {}) },
    });
  } catch (e) {
    const msg = (e as Error)?.message ?? '';
    if (useThink !== undefined && /does not support thinking/i.test(msg)) {
      noThink.add(o.model);
      yield* chatStream(host, o);
      return;
    }
    if (useTools && /does not support tools/i.test(msg)) {
      noTools.add(o.model);
      yield* chatStream(host, o);
      return;
    }
    throw friendly(e, host);
  }

  const onAbort = () => stream.abort();
  o.signal?.addEventListener('abort', onAbort, { once: true });

  let content = '';
  let thinking = '';
  const toolCalls: ToolCall[] = [];
  const started = Date.now();
  let stats: Stats = { promptTokens: 0, evalTokens: 0, tokensPerSec: 0, seconds: 0 };

  try {
    for await (const part of stream) {
      const m = part.message;
      if (m?.thinking) {
        thinking += m.thinking;
        yield { type: 'thinking', text: m.thinking };
      }
      if (m?.content) {
        content += m.content;
        yield { type: 'text', text: m.content };
      }
      if (m?.tool_calls?.length) toolCalls.push(...m.tool_calls);
      if (part.done) {
        const evalSec = (part.eval_duration ?? 0) / 1e9;
        stats = {
          promptTokens: part.prompt_eval_count ?? 0,
          evalTokens: part.eval_count ?? 0,
          tokensPerSec: evalSec > 0 ? (part.eval_count ?? 0) / evalSec : 0,
          seconds: (Date.now() - started) / 1000,
        };
      }
    }
  } catch (e) {
    if ((e as Error)?.name === 'AbortError' || o.signal?.aborted) {
      const err = new Error('Interrupted');
      err.name = 'AbortError';
      throw err;
    }
    throw friendly(e, host);
  } finally {
    o.signal?.removeEventListener('abort', onAbort);
  }

  yield { type: 'done', message: assistantMessage(content, thinking, toolCalls, useTools), stats };
}

function assistantMessage(content: string, thinking: string, toolCalls: ToolCall[], tools?: Tool[]): Message {
  // Small models sometimes write the tool call as text instead of using the native field.
  if (!toolCalls.length && tools?.length) {
    const names = new Set(tools.map((t) => t.function.name!));
    let recovered = extractToolCalls(content, names);
    if (!recovered.calls.length && names.has('edit_file')) recovered = extractEditBlocks(content);
    if (recovered.calls.length) {
      toolCalls = recovered.calls;
      content = recovered.rest;
    }
  }
  const message: Message = { role: 'assistant', content };
  if (thinking) message.thinking = thinking;
  if (toolCalls.length) message.tool_calls = toolCalls;
  return message;
}

/** A hosted model (OpenRouter, Nous Portal, …) through its OpenAI-compatible API. */
async function* chatRemote(r: RemoteModel, o: ChatOptions): AsyncGenerator<StreamEvent> {
  const useTools = o.tools?.length && !noTools.has(o.model) ? o.tools : undefined;
  const started = Date.now();
  try {
    for await (const ev of remoteChat(r, { messages: o.messages, tools: useTools, think: o.think, temperature: o.temperature, format: o.format, signal: o.signal })) {
      if (ev.type !== 'done') {
        yield ev;
        continue;
      }
      const genSec = ev.firstTokenAt ? (Date.now() - ev.firstTokenAt) / 1000 : 0;
      const stats: Stats = {
        promptTokens: ev.promptTokens,
        evalTokens: ev.evalTokens,
        tokensPerSec: genSec > 0 ? ev.evalTokens / genSec : 0,
        seconds: (Date.now() - started) / 1000,
      };
      yield { type: 'done', message: assistantMessage(ev.content, ev.thinking, ev.toolCalls, useTools), stats };
    }
  } catch (e) {
    if ((e as Error)?.name === 'AbortError' || o.signal?.aborted) {
      const err = new Error('Interrupted');
      err.name = 'AbortError';
      throw err;
    }
    // OpenRouter: "No endpoints found that support tool use" — retry without tools, like Ollama's "does not support tools".
    if (useTools && e instanceof RemoteError && e.status >= 400 && e.status < 500 && /tool/i.test(e.message)) {
      noTools.add(o.model);
      return yield* chatRemote(r, o);
    }
    if (/fetch failed|ENOTFOUND|ECONNREFUSED/i.test((e as Error)?.message ?? '')) throw new Error(`Can't reach ${r.provider} at ${r.baseUrl}.`);
    throw e;
  }
}

/** Non-streaming helper for background jobs (titles, summaries, memory extraction). */
export async function complete(host: string, o: Omit<ChatOptions, 'tools'>): Promise<string> {
  let out = '';
  for await (const ev of chatStream(host, { ...o, think: false })) if (ev.type === 'done') out = ev.message.content;
  return out.trim();
}

export interface ModelInfo {
  name: string;
  size: number;
  modified: Date;
  family?: string;
  params?: string;
  quant?: string;
}

export async function listModels(host: string): Promise<ModelInfo[]> {
  try {
    const res = await ollama(host).list();
    return res.models.map((m) => ({
      name: m.name,
      size: m.size,
      modified: new Date(m.modified_at),
      family: m.details?.family,
      params: m.details?.parameter_size,
      quant: m.details?.quantization_level,
    }));
  } catch (e) {
    throw friendly(e, host);
  }
}

export async function modelCapabilities(host: string, model: string): Promise<string[]> {
  if (remoteModel(model)) return ['completion', 'tools', 'vision']; // unknown up front; the provider rejects what it can't do
  try {
    const res = (await ollama(host).show({ model })) as unknown as { capabilities?: string[] };
    return res.capabilities ?? [];
  } catch {
    return [];
  }
}

/** Ask Ollama to unload a model now (frees memory before loading a big one). */
export async function unload(host: string, model: string): Promise<void> {
  if (remoteModel(model)) return;
  try {
    await ollama(host).generate({ model, prompt: '', keep_alive: 0 });
  } catch {}
}

/** Load a model into memory without generating anything. */
export async function warmup(host: string, model: string, keep: string): Promise<void> {
  if (remoteModel(model)) return;
  try {
    await ollama(host).generate({ model, prompt: '', keep_alive: keep });
  } catch {}
}

export async function loadedModels(host: string): Promise<string[]> {
  try {
    return (await ollama(host).ps()).models.map((m) => m.name);
  } catch {
    return [];
  }
}

/** Unload every loaded model except `keep`, so a big model has the GPU memory to itself. */
export async function makeRoomFor(host: string, keep: string): Promise<void> {
  if (remoteModel(keep)) return; // hosted models don't need local GPU memory
  const loaded = await loadedModels(host);
  await Promise.all(loaded.filter((m) => m !== keep).map((m) => unload(host, m)));
}

export async function embed(host: string, model: string, input: string[]): Promise<number[][] | undefined> {
  const remote = remoteModel(model);
  if (remote) return remoteEmbed(remote, input);
  try {
    return (await ollama(host).embed({ model, input, truncate: true })).embeddings;
  } catch {
    return undefined;
  }
}
