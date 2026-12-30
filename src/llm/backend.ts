import type { Message, Tool, ToolCall } from 'ollama';
import type { RequestCost } from '../util/cost';
import type { ReasoningDetail, SentReasoning } from './reasoningdetails';

/**
 * The seam between quail and a model server. Everything above this file talks to a `Backend` and checks its
 * capability flags — never its name — so a new server type is one adapter plus the contract tests in
 * test/backend-contract.test.ts.
 */

/** Thinking control: on/off, or a named level for models that define levels (gpt-oss style). */
export type Think = boolean | 'low' | 'medium' | 'high';

/** Sampler settings a request can carry besides its temperature. Each is sent only when set. */
export interface Sampling {
  topP?: number;
  topK?: number;
  minP?: number;
  presencePenalty?: number;
  repeatPenalty?: number;
}

export interface Capabilities {
  /** The server reports how many prompt tokens came from its KV cache (otherwise quail estimates from timing). */
  cachedTokenCount: boolean;
  /** Exact tokenization through the server. */
  tokenize: boolean;
  /** The server can render a request through the chat template (prefix verification). */
  renderPrompt: boolean;
  /** A server-side cap on reasoning tokens. */
  thinkingBudget: boolean;
  /** `think` accepts levels as well as booleans. */
  thinkingLevels: boolean;
  /** Per-request chat-template kwargs (e.g. preserve_thinking). */
  templateKwargs: boolean;
  /** Prompt cache that spills to host RAM (llama-server --cache-ram). */
  hostPromptCache: boolean;
  /** Parallel slots share one KV pool (llama-server --kv-unified). */
  unifiedKv: boolean;
}

export const NO_CAPS: Capabilities = {
  cachedTokenCount: false,
  tokenize: false,
  renderPrompt: false,
  thinkingBudget: false,
  thinkingLevels: false,
  templateKwargs: false,
  hostPromptCache: false,
  unifiedKv: false,
};

export interface ChatRequest {
  /** The model id as this backend knows it. */
  model: string;
  messages: Message[];
  tools?: Tool[];
  think?: Think;
  /** Only sent when set. A pinned profile leaves it to the server: a different value reloads the model. */
  numCtx?: number;
  keepAlive?: string;
  temperature?: number;
  /**
   * Sampler settings beyond the temperature, for a model with recommended ones or the owner's own (/tune). Omitted: the
   * server's defaults.
   */
  sampling?: Sampling;
  /** Sampling seed (Ollama options.seed, OpenAI `seed`). Only sent when set, so normal requests are unchanged. */
  seed?: number;
  /** JSON schema the reply must follow. */
  format?: object;
  /** Decode cap (num_predict / max_tokens). */
  maxTokens?: number;
  /** Chat-template kwargs, for backends with `templateKwargs`. */
  templateKwargs?: Record<string, unknown>;
  /** Replay `thinking` on assistant messages to the server (the template decides what to render). */
  replayThinking?: boolean;
  /** Reasoning that goes back to the hosted model that wrote it. Only OpenRouter gets it, whatever a caller sets. */
  ownReasoning?: SentReasoning;
  /** Ask for an error when the prompt is longer than the window, on a server that would cut it silently (Ollama). */
  refuseTooLong?: boolean;
  /**
   * The text comes from a conversation with the owner's money records (ChatOptions.holdsMoney), so the server may not
   * pass the request on to another address: only its own was judged.
   */
  holdsMoney?: boolean;
  /**
   * The conversation this request goes on with: a random name (Session.id), the same for each of its requests. A hosted
   * provider then finds what it cached of the ones before. Left out of a request that stands alone: Claude's cache
   * charges a quarter more for text it stores, which only pays when it is read again. For the same reason a request
   * with a `format` names its conversation but has Claude store nothing (OpenAIBackend.body).
   */
  cacheKey?: string;
  signal?: AbortSignal;
}

/** What one request took, and what it cost in money. Every field is per request; aggregate in telemetry. */
export interface RequestMetrics extends RequestCost {
  backend: string;
  /** All prompt tokens of the request (server count, or quail's estimate when the server has none). */
  promptTokens: number;
  /** The server reported no count: promptTokens is an estimate, which nothing may be learned from. */
  promptEstimated?: true;
  /** The same for decodeTokens. */
  decodeEstimated?: true;
  /** Prompt tokens reused from the server's KV cache. */
  cachedTokens: number;
  /** cachedTokens is inferred from prefill time rather than reported by the server. */
  cachedEstimated: boolean;
  /** The provider said nothing about its cache and nothing else tells: cachedTokens is 0 for want of a number. */
  cacheUnknown?: true;
  /** Prompt tokens the server had to evaluate (promptTokens − cachedTokens). */
  evaluatedTokens: number;
  prefillMs: number;
  decodeTokens: number;
  decodeMs: number;
  /** Decode tokens spent on reasoning (estimated by character share when the server doesn't split them). */
  reasoningTokens: number;
  draftAccepted?: number;
  draftProposed?: number;
  /** Time the server spent loading the model for this request. */
  loadMs: number;
  /** The model was (re)loaded for this request: its cache started cold. */
  reloaded: boolean;
  /** Wall-clock time of the whole request, as seen by quail. */
  wallMs: number;
  /** Time to the first streamed token. */
  ttftMs: number;
  /** 'stop' | 'length' | … as reported by the server. */
  doneReason?: string;
}

/** A tool call the model is still writing: its place in the reply, its name, and its argument text so far. */
export interface DraftedCall {
  index: number;
  name: string;
  args: string;
}

/** Why a provider ended a reply it had not finished: an error of its own, or its content filter. */
export type ProviderStop = 'error' | 'content_filter';

/** What of ProviderStop a finish reason says; undefined for a reply that ended by itself or for length. */
export const providerStop = (reason?: string): ProviderStop | undefined =>
  reason === 'error' || reason === 'content_filter' ? reason : undefined;

/** Whether something other than the model ended a reply: the length limit, or the provider. */
export const wasCut = (doneReason?: string): boolean => doneReason === 'length' || !!providerStop(doneReason);

/** Whether a request's numbers can show that the server read again what it had cached. */
export const measuresCache = (m: RequestMetrics) => !m.promptEstimated && !m.cacheUnknown;

export type BackendEvent =
  | { type: 'thinking'; text: string }
  | { type: 'text'; text: string }
  /**
   * The server is still generating but sent nothing to show (a tool call's arguments streaming in, as `args`). It
   * exists for the turn watchdog, which would otherwise take a long, healthy call for a stalled request, and which
   * reads `args` for a call that keeps writing the same thing. `call` is the call being written as far as it has come
   * (`index` counts the reply's calls, `args` is all of its arguments so far), so a client can say what it is.
   */
  | { type: 'progress'; args?: string; call?: DraftedCall }
  /**
   * The server says it is alive and has nothing of the reply yet: a hosted provider's keep-alive comment while the
   * model is busy. The turn watchdog waits longer for it than for silence, but not forever.
   */
  | { type: 'waiting' }
  /**
   * How far the server has read the prompt, in tokens, with what came from its cache. It comes before anything of the
   * reply and is none of it: a request that has only this has not been answered.
   */
  | { type: 'reading'; processed: number; total: number }
  | {
      type: 'done';
      content: string;
      thinking: string;
      toolCalls: ToolCall[];
      metrics: RequestMetrics;
      /**
       * The raw argument text of the last tool call, set only when the reply ended for length: the call's arguments
       * never finished, and a cut-off write_file can be salvaged from them (src/agent/salvage.ts).
       */
      cutOffArguments?: string;
      /**
       * The raw argument text of each call whose arguments could not be read (see readArguments), by its place in
       * `toolCalls`, where it has `{}`: a server refuses a conversation with invalid JSON in a call.
       */
      unreadArguments?: (string | undefined)[];
      /** The reply's reasoning as its model takes it back (OpenRouter). It is for the conversation's save alone. */
      reasoningDetails?: ReasoningDetail[];
    };

export type BackendErrorKind =
  | 'unavailable' // can't connect
  | 'model_not_found'
  | 'no_think' // the model doesn't support thinking
  | 'no_tools' // the model doesn't support tools
  | 'auth'
  | 'bad_request' // includes a prompt longer than the model's context window (BackendError.overflow)
  | 'rate_limit' // the provider answered 429: wait, or check the plan's limits
  | 'truncated' // the stream ended before the reply finished: worth one retry
  | 'stopped' // the provider gave up on a reply it had begun, which may be paid for: worth one retry
  | 'timeout' // the server was reachable, or might be, but didn't answer in time
  | 'bad_tool_call' // the server's own parser rejected the model's tool call: worth one retry
  | 'server';

/** What a server said about a request it refused as longer than the model's context window, as far as it said it. */
export interface ContextOverflow {
  /** The request's size in tokens, as the server counted it. */
  tokens?: number;
  /** The window it has. */
  window?: number;
}

/** What a server said about a failure beyond its message. */
export interface ErrorDetail {
  /** Set when the server refused the request for being longer than the model's context window. */
  overflow?: ContextOverflow;
  /** How long the server asked to wait before the next request (its Retry-After header). */
  retryAfterMs?: number;
  /** Set when OpenRouter refused the request in words about thinking, which may only be a mention of it. */
  namesThinking?: boolean;
  /** Set beside namesThinking when what the server wants is the reasoning of an earlier reply, which it didn't get. */
  lacksReasoning?: boolean;
  /** The server's own words, where the message has more than those: the provider's behind OpenRouter, or only its name. */
  said?: string;
  /** The errors this one tells together: a request that was refused, and refused again with something left out. */
  refusals?: BackendError[];
}

export class BackendError extends Error {
  readonly overflow?: ContextOverflow;
  readonly retryAfterMs?: number;
  readonly namesThinking?: boolean;
  readonly lacksReasoning?: boolean;
  readonly said?: string;
  readonly refusals?: BackendError[];
  /** What the request cost all the same; absent, or with nothing in it, when there was nothing to pay for. */
  cost?: RequestCost;

  constructor(
    message: string,
    readonly kind: BackendErrorKind,
    readonly status?: number,
    /** Why the connection failed, as Node names it (ECONNREFUSED, ECONNRESET…), when that is what went wrong. */
    readonly code?: string,
    detail: ErrorDetail = {},
  ) {
    super(message);
    this.name = 'BackendError';
    this.overflow = detail.overflow;
    this.retryAfterMs = detail.retryAfterMs;
    this.namesThinking = detail.namesThinking;
    this.lacksReasoning = detail.lacksReasoning;
    this.said = detail.said;
    this.refusals = detail.refusals;
  }
}

/** Whether a server answers with `status` when it doesn't take what is in the request. */
export const refusesRequest = (status?: number): boolean => status === 400 || status === 422;

/** The refusal of a request longer than the context window that `e` is, or undefined when it is anything else. */
export function overflowOf(e: unknown): ContextOverflow | undefined {
  return e instanceof BackendError ? e.overflow : undefined;
}

const NAMES_CONTEXT =
  /context (?:length|window|size|limit)|maximum (?:context|(?:prompt|model) length)|(?:prompt|input) is too long|input token count|reduce the length of the messages/i;
const SAYS_EXCEEDED = /exceed|too (?:long|large|many)|maximum|longer than|reduce/i;

/**
 * Reads an error message as a refusal of a request longer than the context window, with the sizes it names; undefined
 * when it is about something else. The wordings: llama-server "request (135190 tokens) exceeds the available context
 * size (131072 tokens)"; OpenAI, vLLM and OpenRouter "maximum context length is 32768 tokens. However, you requested
 * about 40000 tokens" or "your messages resulted in 40000 tokens"; Anthropic "prompt is too long: 210000 tokens >
 * 200000 maximum"; Gemini "input token count (1200000) exceeds the maximum number of tokens allowed (1048576)"; xAI
 * "maximum prompt length is 131072 but the request contains 537812 tokens"; a newer vLLM "longer than the maximum model
 * length of 32768"; Groq "reduce the length of the messages"; Ollama "the input length (40000 tokens) exceeds the context
 * length (32768)", or without the sizes; Amazon Bedrock "Input is too long for requested model". A limit on the reply
 * ("max_tokens is too large") is none.
 */
export function contextOverflow(message: string): ContextOverflow | undefined {
  if (!NAMES_CONTEXT.test(message) || !SAYS_EXCEEDED.test(message)) return undefined;
  const count = (pattern: RegExp) => {
    const n = Number(pattern.exec(message)?.[1].replaceAll(',', ''));
    return Number.isSafeInteger(n) && n > 0 ? n : undefined;
  };
  return {
    tokens: count(
      /(?:request \(|input length \(|resulted in |requested (?:about )?|too long: |token count \(|request contains )(\d[\d,]*)/i,
    ),
    window: count(
      /(?:(?:context|prompt|model) (?:length|window|size) (?:is |of |\()|tokens > |tokens allowed \()(\d[\d,]*)/i,
    ),
  };
}

/** Whether `e` says that a reply broke off part way: what came of it is no answer, and asking once more may give one. */
export const isBrokenOff = (e: unknown): e is BackendError =>
  e instanceof BackendError && (e.kind === 'truncated' || e.kind === 'stopped');

/** The code of a failed fetch, which keeps it in its cause: 'ECONNREFUSED' when nothing listens at the address. */
export function connectCode(e: unknown): string | undefined {
  const code = (e as { cause?: { code?: unknown } } | undefined)?.cause?.code;
  return typeof code === 'string' ? code : undefined;
}

/** The error every backend throws when its signal aborts the request. */
export function abortError(): Error {
  const err = new Error('Interrupted');
  err.name = 'AbortError';
  return err;
}

export const isAbort = (e: unknown, signal?: AbortSignal) => (e as Error)?.name === 'AbortError' || !!signal?.aborted;

/**
 * The stream closed before the server's final chunk (Ollama's `done`, OpenAI's finish_reason or [DONE]): what
 * arrived is part of a reply, and storing it as a finished answer, or running a half-streamed tool call, is wrong.
 */
export function truncatedError(server: string, detail?: string): BackendError {
  return new BackendError(
    `${server}'s stream ended before the reply finished${detail ? ` (${detail})` : ''}. Try again.`,
    'truncated',
  );
}

/**
 * Messages from a server's tool-call parser rejecting what the model wrote, rather than anything about the request:
 * Ollama's XML parser (models whose template emits XML-style calls, e.g. qwen3.5), its JSON tool parser, and the same
 * through its /v1 endpoint. Matched narrowly so an unrelated server error is never retried as one.
 */
const BAD_TOOL_CALL = /XML syntax error|error parsing tool call|failed to parse JSON/i;

/**
 * Whether a server error is its tool-call parser failing on the model's output. A 4xx is never one: there the server
 * is rejecting quail's own request body (a "failed to parse JSON" 400 is quail's bug, not the model's).
 */
export function isBadToolCall(message: string, status?: number): boolean {
  if (status !== undefined && status < 500) return false;
  return BAD_TOOL_CALL.test(message);
}

/** undici's error codes for the timeouts Node's fetch applies on its own; none of them can be set per request. */
const CONNECT_TIMEOUTS = new Set(['UND_ERR_CONNECT_TIMEOUT', 'ETIMEDOUT']);
const REPLY_TIMEOUTS = new Set(['UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT']);

/**
 * Whether `e` is a timeout, and where it struck. Node's fetch gives up after 10 s without a connection and after
 * 300 s without response headers or between two body chunks, and reports it as "fetch failed" or "terminated" with
 * the reason in `cause`: matched on the message alone, that reads like a server that is down.
 */
export function timeoutPhase(e: unknown): 'connect' | 'reply' | undefined {
  const seen: unknown[] = [e];
  for (let i = 0; i < seen.length && i < 8; i++) {
    const c = seen[i] as { name?: string; code?: string; cause?: unknown; errors?: unknown[] } | undefined;
    if (!c || typeof c !== 'object') continue;
    if (c.code && CONNECT_TIMEOUTS.has(c.code)) return 'connect';
    if ((c.code && REPLY_TIMEOUTS.has(c.code)) || c.name === 'TimeoutError') return 'reply';
    seen.push(c.cause, ...(Array.isArray(c.errors) ? c.errors : [])); // AggregateError: one per address tried
  }
  return undefined;
}

/** Undici's and the system's codes for a connection that was made, and then broke. */
const BROKEN_CONNECTIONS = new Set(['UND_ERR_SOCKET', 'ECONNRESET', 'EPIPE']);

/**
 * Whether a fetch that failed with `e` may have reached the server, which then sent no answer: a provider may charge
 * for what it did by then. Not so when nothing took the connection.
 */
export const mayHaveArrived = (e: unknown): boolean =>
  timeoutPhase(e) === 'reply' || BROKEN_CONNECTIONS.has(connectCode(e) ?? '');

/**
 * A timeout, told apart from a refused connection: which side gave up, and `setting` (where the address is set) for
 * a server that never answered the connection.
 */
export function timeoutError(server: string, phase: 'connect' | 'reply', setting: string): BackendError {
  return new BackendError(
    phase === 'connect'
      ? `Timed out connecting to ${server}: nothing answered at that address. Check that the server is running and the address is right (${setting}).`
      : `${server} timed out: it took the request but sent nothing for 5 minutes. A model that is loading, or reading a very long prompt, can take that long. Try again.`,
    'timeout',
  );
}

export interface Backend {
  /** For telemetry only. Behaviour must depend on `caps`, not on this. */
  readonly name: string;
  readonly caps: Capabilities;
  chat(req: ChatRequest): AsyncGenerator<BackendEvent>;
  /** Token ids for `text` (backends with `caps.tokenize`). */
  tokenize?(text: string, model: string): Promise<number[]>;
  /** The exact prompt string the server would build for `req` (backends with `caps.renderPrompt`). */
  renderPrompt?(req: ChatRequest): Promise<string>;
  /** A short hash of the chat template the server uses for `model`, for telemetry. */
  templateHash?(model: string): Promise<string | undefined>;
}

/** Split decode tokens between reasoning and the visible reply by character share (servers that don't split them). */
export function reasoningShare(decodeTokens: number, thinking: string, content: string, toolCalls: ToolCall[]): number {
  if (!thinking) return 0;
  const rest = content.length + (toolCalls.length ? JSON.stringify(toolCalls).length : 0);
  return Math.round((decodeTokens * thinking.length) / Math.max(1, thinking.length + rest));
}

/** Loads under this many ms are just the server touching an already-loaded model. */
export const RELOAD_MS = 500;
