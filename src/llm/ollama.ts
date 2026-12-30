import { createHash } from 'node:crypto';
import { type ModelResponse, Ollama, type ChatRequest as OllamaChat, type ToolCall } from 'ollama';
import { advice } from '../advice';
import { holdsSignIn, shownAddress, withShownAddresses } from '../util/http';
import {
  abortError,
  type Backend,
  BackendError,
  type BackendEvent,
  type Capabilities,
  type ChatRequest,
  connectCode,
  contextOverflow,
  isAbort,
  isBadToolCall,
  NO_CAPS,
  RELOAD_MS,
  reasoningShare,
  timeoutError,
  timeoutPhase,
  truncatedError,
} from './backend';
import { calibration, recordColdPrefill } from './calibration';
import { redirectFor, redirectRefused } from './stayshere';
import { takesThinkLevels } from './thinklevels';
import { estimatePrompt, estimateReply } from './tokens';

/**
 * A streamed chat request with a field the client's types lack. Without `truncate: false`, Ollama drops the oldest
 * messages of a prompt that is longer than num_ctx and says nothing: the model answers without them, and the count it
 * reports is of what was left. With it, Ollama answers with an error. A build that doesn't know the field ignores it.
 */
type OllamaRequest = OllamaChat & { stream: true; truncate?: false };

/** The refusal of a prompt as too long, with the window quail asked for: Ollama's message may name no sizes. */
function withWindow(e: Error, numCtx: number | undefined): Error {
  if (!(e instanceof BackendError) || !e.overflow || e.overflow.window || !numCtx) return e;
  return new BackendError(e.message, e.kind, e.status, e.code, { overflow: { ...e.overflow, window: numCtx } });
}

/** Fields newer Ollama builds add to the final chunk (not in the client's types yet). */
interface DoneChunk {
  done: boolean;
  done_reason?: string;
  prompt_eval_count?: number;
  prompt_eval_cached_count?: number;
  prompt_eval_duration?: number;
  eval_count?: number;
  eval_duration?: number;
  load_duration?: number;
  /** Speculative decoding (MTP / draft) counters, when the build reports them. */
  draft_count?: number;
  draft_accepted_count?: number;
}

export class OllamaUnavailable extends BackendError {
  constructor(message: string, code?: string) {
    super(message, 'unavailable', undefined, code);
  }
}

const clients = new Map<string, Ollama>();

/** Ollama's wording when its llama runner process dies, e.g. "llama runner process has terminated: exit status 2". */
const RUNNER_CRASH = /runner process (?:has )?terminated|llama runner .*(?:exit|crash)/i;
/** Ollama's wording when a model won't fit in memory, from the load or from a failed GPU allocation. */
const NOT_ENOUGH_MEMORY =
  /requires more system memory|out of memory|insufficient memory|cudaMalloc failed|failed to allocate/i;

export function ollamaClient(host: string): Ollama {
  let c = clients.get(host);
  if (!c) clients.set(host, (c = new Ollama({ host })));
  return c;
}

/** A client for one request with a conversation's text, which ends with `signal` and is held to `host` (redirectFor). */
export function ollamaClientFor(
  host: string,
  { signal, holdsMoney }: Pick<ChatRequest, 'signal' | 'holdsMoney'>,
): Ollama {
  if (!signal && !holdsMoney) return ollamaClient(host);
  const both = (own?: AbortSignal | null) => (own && signal ? AbortSignal.any([own, signal]) : (own ?? signal));
  const redirect = redirectFor(holdsMoney);
  return new Ollama({
    host,
    fetch: (input, init) => fetch(input, { ...init, redirect, signal: both(init?.signal) }),
  });
}

/**
 * A client for one question that nobody should wait long for: its request ends after `ms`. A server that takes
 * connections and answers none (stuck, or busy loading a model) would otherwise hold the question for ever.
 */
export const briefOllamaClient = (host: string, ms: number): Ollama =>
  new Ollama({ host, fetch: (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(ms) }) });

/**
 * The models of the Ollama at `host`, which can also be another server's address: 'no Ollama' when that one doesn't know
 * the question. Undefined when it says neither within `ms`.
 */
export async function ollamaModelsAt(host: string, ms: number): Promise<ModelResponse[] | 'no Ollama' | undefined> {
  let status = 0;
  const ask: typeof fetch = async (url, init) => {
    const reply = await fetch(url, { ...init, signal: AbortSignal.timeout(ms) });
    status = reply.status;
    return reply.ok ? reply : Response.json({}); // ollama-js prints what it does with a refusal
  };
  try {
    const said = await new Ollama({ host, fetch: ask }).list();
    if ('models' in said) return Array.isArray(said.models) ? said.models : undefined;
    // LM Studio answers what it doesn't know with a 200 as well.
    return [200, 404, 405].includes(status) ? 'no Ollama' : undefined;
  } catch {
    return undefined;
  }
}

export function mapOllamaError(e: unknown, host: string): Error {
  if (e instanceof BackendError) return e;
  // fetch refuses such an address itself, so no request to it gets any further.
  if (holdsSignIn(host)) return new BackendError(advice('ollamaSignIn'), 'bad_request');
  const msg = withShownAddresses((e as Error)?.message ?? String(e));
  const server = `Ollama at ${shownAddress(host)}`;
  const passedOn = redirectRefused(e, server, true);
  if (passedOn) return passedOn;
  // ollama-js, when the response closed before its `done` chunk.
  if (/did not receive done/i.test(msg)) return truncatedError(server);
  // Before the "can't reach" check: a timeout also says "fetch failed" or "terminated", and restarting a server
  // that is busy loading a model would only make it slower.
  const timeout = timeoutPhase(e);
  if (timeout) return timeoutError(server, timeout, '`host` in config.toml, or OLLAMA_HOST');
  // Ollama is up, but its model process died (often out of memory): it says "terminated", which the check below
  // would take for a server that went away. A smaller model or a lower num_ctx is the fix, not starting Ollama.
  if (RUNNER_CRASH.test(msg))
    return new BackendError(
      `The model process in Ollama stopped (${msg}). It most often runs out of memory: pick a smaller model with /model or lower num_ctx in config.toml, and check the Ollama log if it keeps happening.`,
      'server',
    );
  // Ollama adds the last memory error in its log, however old, below a refusal: the refusal is what happened.
  const refusal = msg.split('\n')[0];
  if (NOT_ENOUGH_MEMORY.test(msg) && (NOT_ENOUGH_MEMORY.test(refusal) || !contextOverflow(refusal)))
    return new BackendError(
      `${msg} — pick a smaller model with /model or lower num_ctx in config.toml, or close other apps using memory.`,
      'server',
      (e as { status_code?: number })?.status_code,
    );
  const code = connectCode(e);
  // Refused, or the server went away mid-response (it was stopped or crashed).
  if (
    /ECONNREFUSED|fetch failed|ENOTFOUND|ECONNRESET|terminated|other side closed|socket hang up/i.test(msg) ||
    code === 'ECONNREFUSED' ||
    code === 'UND_ERR_SOCKET'
  )
    return new OllamaUnavailable(`Can't reach ${server}. ${advice('ollamaDown')}`, code);
  const status = (e as { status_code?: number })?.status_code;
  if (/does not support thinking/i.test(msg)) return new BackendError(msg, 'no_think', status);
  if (/does not support tools/i.test(msg)) return new BackendError(msg, 'no_tools', status);
  if (/not found/i.test(msg) && /model/i.test(msg))
    return new BackendError(`${msg} — ${advice('ollamaModel')}`, 'model_not_found', status);
  if (isBadToolCall(msg, status)) return new BackendError(msg, 'bad_tool_call', status);
  const overflow = contextOverflow(msg);
  return new BackendError(msg, overflow || (status && status < 500) ? 'bad_request' : 'server', status, undefined, {
    overflow,
  });
}

/**
 * Ollama's native /api/chat. Newer builds (0.40+) report prompt_eval_cached_count; older ones don't, and quail
 * then infers reuse from prefill time against this model's measured cold prefill rate.
 */
export class OllamaBackend implements Backend {
  readonly name = 'ollama';
  readonly caps: Capabilities;
  private templates = new Map<string, Promise<string | undefined>>();

  constructor(
    readonly host: string,
    /** Whether the server reports prompt_eval_cached_count, if known; assumed until a reply shows otherwise. */
    reportsCached?: boolean,
  ) {
    this.caps = { ...NO_CAPS, thinkingLevels: true, cachedTokenCount: reportsCached ?? true };
  }

  async *chat(req: ChatRequest): AsyncGenerator<BackendEvent> {
    // A client per request whose fetch carries our signal: aborting then also cancels a request that hasn't
    // received its response headers yet (a model still loading), not only a stream in progress.
    const api = ollamaClientFor(this.host, req);
    const started = Date.now();
    if (req.signal?.aborted) throw abortError();
    const options: Record<string, unknown> = {};
    if (req.numCtx !== undefined) options.num_ctx = req.numCtx;
    if (req.temperature !== undefined) options.temperature = req.temperature;
    if (req.sampling?.topP !== undefined) options.top_p = req.sampling.topP;
    if (req.sampling?.topK !== undefined) options.top_k = req.sampling.topK;
    if (req.sampling?.minP !== undefined) options.min_p = req.sampling.minP;
    if (req.sampling?.presencePenalty !== undefined) options.presence_penalty = req.sampling.presencePenalty;
    if (req.sampling?.repeatPenalty !== undefined) options.repeat_penalty = req.sampling.repeatPenalty;
    if (req.seed !== undefined) options.seed = req.seed;
    if (req.maxTokens !== undefined) options.num_predict = req.maxTokens;
    const messages = req.replayThinking ? req.messages : req.messages.map(({ thinking: _t, ...m }) => m);

    let stream;
    try {
      const request: OllamaRequest = {
        model: req.model,
        messages,
        tools: req.tools,
        think: typeof req.think === 'string' && !takesThinkLevels(req.model) ? true : req.think,
        format: req.format,
        stream: true,
        keep_alive:
          req.keepAlive !== undefined && /^-?\d+$/.test(req.keepAlive.trim()) ? Number(req.keepAlive) : req.keepAlive,
        options,
        ...(req.refuseTooLong ? { truncate: false } : {}),
      };
      stream = await api.chat(request);
    } catch (e) {
      if (isAbort(e, req.signal)) throw abortError();
      throw withWindow(mapOllamaError(e, this.host), req.numCtx);
    }

    const onAbort = () => stream.abort();
    if (req.signal?.aborted) onAbort();
    req.signal?.addEventListener('abort', onAbort, { once: true });

    let content = '';
    let thinking = '';
    const toolCalls: ToolCall[] = [];
    let ttft = 0;
    let done: DoneChunk | undefined;
    try {
      for await (const part of stream) {
        const m = part.message;
        if (!ttft && (m?.thinking || m?.content || m?.tool_calls?.length)) ttft = Date.now() - started;
        if (m?.thinking) {
          thinking += m.thinking;
          yield { type: 'thinking', text: m.thinking };
        }
        if (m?.content) {
          content += m.content;
          yield { type: 'text', text: m.content };
        }
        if (m?.tool_calls?.length) toolCalls.push(...m.tool_calls);
        if (part.done) done = part as unknown as DoneChunk;
      }
    } catch (e) {
      if (isAbort(e, req.signal)) throw abortError();
      throw withWindow(mapOllamaError(e, this.host), req.numCtx);
    } finally {
      req.signal?.removeEventListener('abort', onAbort);
    }
    if (req.signal?.aborted) throw abortError();
    // ollama-js throws when the stream ends early; this guards a client that doesn't.
    if (!done) throw truncatedError(`Ollama at ${shownAddress(this.host)}`);

    const d = done;
    const promptTokens = d.prompt_eval_count || estimatePrompt(req.model, req);
    const prefillMs = (d.prompt_eval_duration ?? 0) / 1e6;
    const loadMs = (d.load_duration ?? 0) / 1e6;
    const decodeTokens = d.eval_count || estimateReply(req.model, { content, thinking, tool_calls: toolCalls });
    let cachedTokens: number;
    let cachedEstimated = false;
    if (typeof d.prompt_eval_cached_count === 'number') {
      this.caps.cachedTokenCount = true;
      cachedTokens = d.prompt_eval_cached_count;
    } else {
      this.caps.cachedTokenCount = false;
      cachedEstimated = true;
      cachedTokens = estimateCached(req.model, promptTokens, prefillMs, loadMs);
    }
    // A cold prompt calibrates the rate, when the server counted it: one it reports as uncached, or a model just loaded.
    const cold = cachedEstimated ? loadMs > RELOAD_MS : cachedTokens === 0;
    if (cold && d.prompt_eval_count) recordColdPrefill(req.model, d.prompt_eval_count, prefillMs);
    yield {
      type: 'done',
      content,
      thinking,
      toolCalls,
      metrics: {
        backend: this.name,
        promptTokens,
        ...(d.prompt_eval_count ? {} : { promptEstimated: true }),
        cachedTokens,
        cachedEstimated,
        evaluatedTokens: Math.max(0, promptTokens - cachedTokens),
        prefillMs,
        decodeTokens,
        ...(d.eval_count ? {} : { decodeEstimated: true }),
        decodeMs: (d.eval_duration ?? 0) / 1e6,
        reasoningTokens: reasoningShare(decodeTokens, thinking, content, toolCalls),
        ...(d.draft_count !== undefined
          ? { draftProposed: d.draft_count, draftAccepted: d.draft_accepted_count ?? 0 }
          : {}),
        loadMs,
        reloaded: loadMs > RELOAD_MS,
        wallMs: Date.now() - started,
        ttftMs: ttft || Date.now() - started,
        doneReason: d.done_reason,
      },
    };
  }

  templateHash(model: string): Promise<string | undefined> {
    let p = this.templates.get(model);
    if (!p) {
      p = ollamaClient(this.host)
        .show({ model })
        .then((r) => (r.template ? createHash('sha256').update(r.template).digest('hex').slice(0, 12) : undefined))
        .catch(() => undefined);
      this.templates.set(model, p);
    }
    return p;
  }
}

/**
 * Without a reported count: tokens the server evaluated ≈ prefill time × this model's cold prefill rate, and the
 * rest of the prompt was cached. A just-loaded model has an empty cache.
 */
function estimateCached(model: string, promptTokens: number, prefillMs: number, loadMs: number): number {
  if (loadMs > RELOAD_MS) return 0;
  const rate = calibration(model).coldPrefill?.tokPerMs;
  if (!rate) return 0; // unknown: assume nothing was reused rather than overstate it
  const evaluated = Math.min(promptTokens, Math.round(prefillMs * rate));
  return Math.max(0, promptTokens - evaluated);
}
