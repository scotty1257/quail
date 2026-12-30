import type { Message, ToolCall } from 'ollama';
import { missingKeyAdvice, refusedKeyAdvice, signInAddressAdvice } from '../advice';
import { holdsSignIn, shownAddress, withoutOwnKey } from '../util/http';
import {
  abortError,
  type Backend,
  BackendError,
  type BackendEvent,
  type Capabilities,
  type ChatRequest,
  type ContextOverflow,
  connectCode,
  contextOverflow,
  type DraftedCall,
  type ErrorDetail,
  isAbort,
  isBadToolCall,
  mayHaveArrived,
  NO_CAPS,
  type ProviderStop,
  providerStop,
  reasoningShare,
  refusesRequest,
  timeoutError,
  timeoutPhase,
  truncatedError,
} from './backend';
import { explainRouterError } from './llamalog';
import { type JsonScan, readArguments, scanFrom, scanJson } from './nearjson';
import { type ReportedCost, requestCost } from './openrouter';
import { isElsewhere, missingKey, type RemoteModel } from './providers';
import {
  joinDetails,
  type ReasoningDetail,
  readDetails,
  refusesReasoning,
  type SentReasoning,
} from './reasoningdetails';
import { redirectFor, redirectRefused } from './stayshere';
import { blockGoesOn, endsReasoning, TextBefore, THINK_CLOSE, THINK_OPEN } from './thinktag';
import { estimatePrompt, estimateReply } from './tokens';

/** OpenAI-compatible chat (OpenRouter, Nous Portal, vLLM, LM Studio, llama-server…) speaking quail's Ollama-shaped messages. */

/** @deprecated kept for callers that match on it; new code checks BackendError.kind. */
class RemoteError extends BackendError {
  constructor(message: string, status: number, detail: ErrorDetail = {}) {
    super(
      message,
      status === 401 || status === 403
        ? 'auth'
        : status === 404
          ? 'model_not_found'
          : status === 429
            ? 'rate_limit'
            : status < 500
              ? 'bad_request'
              : 'server',
      status,
      undefined,
      detail,
    );
  }
}

/** Refuses a provider whose address holds a user name or password, before a request that could only fail. */
export function refuseSignIn(r: RemoteModel): void {
  if (holdsSignIn(r.baseUrl)) throw new BackendError(signInAddressAdvice(r), 'auth');
}

function headers(r: RemoteModel): Record<string, string> {
  refuseSignIn(r);
  if (missingKey(r)) throw new BackendError(`No API key for ${r.provider}. ${missingKeyAdvice(r)}`, 'auth');
  return {
    'Content-Type': 'application/json',
    ...(r.apiKey ? { Authorization: `Bearer ${r.apiKey}` } : {}),
    ...r.headers,
  };
}

/** The provider and its address, for messages about a server that never answered. */
const serverAt = (r: RemoteModel) => `${r.provider} at ${shownAddress(r.baseUrl)}`;

/** Where a provider's address is set, for messages about a server that never answered. */
const addressSetting = (r: RemoteModel) => `baseUrl under [providers.${r.provider}] in config.toml`;

/** An image's type by its first bytes; undefined for one model servers don't read (an SVG, a HEIC photo). */
function mime(b64: string): string | undefined {
  if (b64.startsWith('iVBORw0KGgo')) return 'image/png';
  if (b64.startsWith('/9j/')) return 'image/jpeg';
  if (b64.startsWith('R0lG')) return 'image/gif';
  if (b64.startsWith('UklG')) return 'image/webp';
  return undefined;
}

/** Stands in for an image of a type servers don't read. A front end refuses one, so this is for a tool's or an old save's. */
const UNREAD_TYPE = '[an image was left out: it is not a PNG, JPEG, GIF or WebP]';

/**
 * A message's text and images as OpenAI content parts, each image a base64 data URL. One of another type is left out:
 * a server refuses the whole request for it, and every later one, since each carries the conversation again.
 */
function withImages(text: string, images: (string | Uint8Array)[]): unknown[] {
  const encoded = images.map((i) => (typeof i === 'string' ? i : Buffer.from(i).toString('base64')));
  const readable = encoded.filter((b) => mime(b));
  return [
    { type: 'text', text: readable.length < encoded.length ? `${text}\n${UNREAD_TYPE}` : text },
    ...readable.map((b) => ({ type: 'image_url', image_url: { url: `data:${mime(b)};base64,${b}` } })),
  ];
}

/**
 * Whether a model gets the pictures in tool results in a message after them, as OpenAI's API has it: a hosted one that
 * isn't Claude. Claude takes them in the result itself, and so does llama-server.
 */
export const picturesFollowResults = (r: RemoteModel): boolean => isElsewhere(r) && !/^~?anthropic\//.test(r.id);

interface OpenAIForm {
  reasoning?: boolean;
  own?: SentReasoning;
  /** Pictures in tool results go after them (picturesFollowResults); else each message stays one. */
  picturesFollow?: boolean;
}

/**
 * Ollama messages → OpenAI messages. Ollama has no tool-call ids, so we assign them and pair tool results in order.
 * Arguments are serialized in the order the model produced them: templates render them in that order, so
 * reordering would change bytes the server already has cached. `own` is reasoning that goes back as its model gave it,
 * in place of the text quail read from it.
 */
export function toOpenAIMessages(msgs: Message[], o: OpenAIForm = {}): unknown[] {
  const out: unknown[] = [];
  let pending: string[] = [];
  let n = 0;
  /** The pictures of the step's results so far: nothing may stand between two results of one reply. */
  let following: unknown[] = [];
  for (const [at, m] of msgs.entries()) {
    if (m.role === 'assistant') {
      const msg: Record<string, unknown> = {
        role: 'assistant',
        content: m.content || (m.tool_calls?.length ? null : ''),
      };
      const own = o.own?.get(at);
      if (own) msg.reasoning_details = own;
      else if (o.reasoning && m.thinking) msg.reasoning_content = m.thinking;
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
      // A screenshot result carries its image as content parts: llama-server accepts image_url parts in a tool
      // message (checked live), so the image stays next to the call that took it.
      const inside = m.images?.length && !o.picturesFollow;
      const content = inside ? withImages(m.content, m.images ?? []) : m.content;
      out.push({ role: 'tool', tool_call_id: pending.shift() ?? `call_${n++}`, content });
      if (m.images?.length && !inside) following.push(...withImages(followingNote(m), m.images));
      if (following.length && msgs[at + 1]?.role !== 'tool') {
        out.push({ role: 'user', content: following });
        following = [];
      }
    } else if (m.images?.length) {
      out.push({ role: m.role, content: withImages(m.content, m.images) });
    } else out.push({ role: m.role, content: m.content });
  }
  return out;
}

/** Says whose pictures follow, in the message that has them. */
const followingNote = (m: Message) => `[from the result of ${m.tool_name ?? 'a tool'} above]`;

/**
 * Inline reasoning delimiters, as [open, close]. `<think>` is Hermes, Qwen and most open models; `<|channel>thought`
 * is Gemma-style, which NVIDIA NIM passes through in `content` for some models (nemotron-3.5-bolt-e4b).
 */
const THINK_TAGS: [string, string][] = [
  [THINK_OPEN, THINK_CLOSE],
  ['<|channel>thought', '<channel|>'],
];
/** The length of the longest tail of `s` that is the start of one of `tags` (a tag split across chunks). */
function partialTagTail(s: string, tags: string[]): number {
  for (let k = Math.min(Math.max(...tags.map((t) => t.length)) - 1, s.length); k > 0; k--) {
    const tail = s.slice(-k);
    if (tags.some((t) => t.length > k && t.startsWith(tail))) return k;
  }
  return 0;
}

/**
 * What a piece of the stream adds to the answer and to the reasoning. When earlier text turns out to be reasoning,
 * `retract` is the start of the answer so far that moves there, and `dropped` how much after it goes too: the tag.
 */
interface SplitText {
  text: string;
  thinking: string;
  retract?: string;
  dropped?: number;
}

/**
 * Splits inline reasoning (`<think>…</think>` and the like) out of streamed content. A model reasons before it answers,
 * so a `<think>` counts only while no word of the answer has come; after that it is a word itself.
 */
export class ThinkSplitter {
  private buf = '';
  /** The closing tag while inside reasoning; undefined outside it. */
  private close: string | undefined;
  /** Drop the newlines after the end of reasoning, even when they arrive in the next chunk. */
  private skipNewlines = false;
  /**
   * False until reasoning has been found. Some templates open `<think>` in the prompt, so a reply can start inside
   * reasoning with only its closing tag; until then, a `</think>` may be that close (see endsReasoning).
   */
  private seenTag = false;
  /** Text streamed out before any tag, which is reasoning if its orphan `</think>` turns up later. */
  private emittedBeforeTag = '';
  /** That text, and as much of the buffer as was looked through for an orphan `</think>`. */
  private readonly before = new TextBefore();
  private lookedThrough = 0;
  /**
   * An orphan `</think>` in an open code block, by where it starts in the text since the start of the reply. It ends
   * reasoning if the block never ends, which only the end of the reply can tell.
   */
  private closeInBlock: { at: number; fence: string } | undefined;
  /** Whether a word of the answer has been streamed out. */
  private answering = false;

  push(chunk: string, flush = false): SplitText {
    this.buf += chunk;
    let text = '';
    let thinking = '';
    let retract: string | undefined;
    let undecided = -1;
    for (;;) {
      if (this.skipNewlines && this.buf) {
        this.buf = this.buf.replace(/^[\r\n]+/, '');
        if (this.buf) this.skipNewlines = false;
      }
      if (this.close) {
        const at = this.buf.indexOf(this.close);
        if (at >= 0) {
          thinking += this.buf.slice(0, at);
          this.buf = this.buf.slice(at + this.close.length);
          this.close = undefined;
          continue;
        }
      } else {
        const next = this.nextOpen();
        const orphan = this.seenTag ? undefined : this.orphanClose(flush);
        if (orphan && (!next || orphan.at < next.at)) {
          if (!orphan.decided) {
            undecided = orphan.at;
          } else {
            // The text already streamed out was the start of the reasoning, so the caller moves it there.
            retract = this.emittedBeforeTag;
            this.emittedBeforeTag = '';
            thinking += this.buf.slice(0, orphan.at);
            this.buf = this.buf.slice(orphan.at + THINK_CLOSE.length);
            this.seenTag = true;
            this.answering = false;
            this.skipNewlines = true;
            continue;
          }
        } else if (next) {
          const said = this.buf.slice(0, next.at);
          text += said;
          this.answering ||= /\S/.test(said);
          this.buf = this.buf.slice(next.at + next.open.length);
          this.close = next.close;
          this.seenTag = true;
          this.skipNewlines = next.open !== THINK_OPEN;
          continue;
        }
      }
      // Hold back a tail that could be the start of a tag split across chunks, or a tag the next character decides.
      const openers = THINK_TAGS.map(([o]) => o);
      const maybeTag = this.close ? [this.close] : this.seenTag ? openers : [...openers, THINK_CLOSE];
      const partial = flush ? 0 : partialTagTail(this.buf, maybeTag);
      const keep = undecided < 0 ? partial : this.buf.length - undecided;
      const emit = this.buf.slice(0, this.buf.length - keep);
      this.buf = this.buf.slice(this.buf.length - keep);
      if (this.close) {
        thinking += emit;
      } else {
        text += emit;
        this.answering ||= /\S/.test(emit);
        if (!this.seenTag) {
          this.emittedBeforeTag += emit;
          this.before.read(emit.slice(this.lookedThrough));
          this.lookedThrough = 0;
        }
      }
      return (flush && this.reasoningToOpenBlock(text)) || { text, thinking, retract };
    }
  }

  /**
   * At the end of the reply, the split at the `</think>` in a code block that never ended; undefined for none. `last`
   * is the text that wasn't streamed out yet.
   */
  private reasoningToOpenBlock(last: string): SplitText | undefined {
    if (this.seenTag || !this.closeInBlock) return;
    const { at, fence } = this.closeInBlock;
    const all = this.emittedBeforeTag;
    const after = all.slice(at + THINK_CLOSE.length);
    if (!blockGoesOn(fence, after)) return;
    const answer = all.length - after.replace(/^[\r\n]+/, '').length;
    const streamed = all.length - last.length;
    return {
      retract: all.slice(0, Math.min(at, streamed)),
      dropped: Math.max(0, Math.min(answer, streamed) - at),
      thinking: all.slice(streamed, Math.max(at, streamed)),
      text: all.slice(Math.max(answer, streamed)),
    };
  }

  /** The first tag in the buffer that opens reasoning. */
  private nextOpen(): { open: string; close: string; at: number } | undefined {
    for (const { 0: open, index: at } of this.buf.matchAll(/<think>|<\|channel>thought/g)) {
      if (open === THINK_OPEN && (this.answering || this.buf.slice(0, at).trim())) continue;
      return { open, close: new Map(THINK_TAGS).get(open)!, at };
    }
  }

  /** The `</think>` in the buffer that ends reasoning the template opened; not decided until enough follows it. */
  private orphanClose(flush: boolean): { at: number; decided: boolean } | undefined {
    let at = this.buf.indexOf(THINK_CLOSE, this.lookedThrough);
    for (; at >= 0; at = this.buf.indexOf(THINK_CLOSE, at + 1)) {
      this.before.read(this.buf.slice(this.lookedThrough, at));
      this.lookedThrough = at;
      const after = this.buf.slice(at + THINK_CLOSE.length);
      const ends = endsReasoning(this.before, after, flush);
      if (ends === undefined) return { at, decided: false };
      if (!ends) continue;
      const { fence } = this.before.code.open;
      if (!fence) return { at, decided: true };
      this.closeInBlock = { at: this.emittedBeforeTag.length + at, fence };
    }
  }
}

/**
 * How servers say a model can't call tools: OpenRouter "No endpoints found that support tool use", Ollama and most
 * others "does not support tools", vLLM `"auto" tool choice requires --enable-auto-tool-choice`, llama-server
 * without --jinja "tools param requires --jinja flag" (older builds: "Cannot use tools with stream").
 */
const NO_TOOLS =
  /no endpoints found.*tool|does(?: not|n't) support (?:tool|function)|(?:tools?|function) (?:use |calling )?(?:(?:is|are) )?not supported|tool choice requires|tools? param requires|cannot use tools/i;

/**
 * A 4xx about the request's size or rate. It can mention tools ("6000 of tool input") or reasoning, but it is never
 * evidence that the model lacks the feature, and a no_tools or no_think verdict lasts for the whole process.
 */
const NOT_A_FEATURE = /context|too long|maximum.*length|token limit|rate.?limit|quota/i;

const THINKING = '(?:think|reasoning)';
/**
 * How servers say that a model doesn't take the thinking field as it was sent: "does not support thinking", "Unsupported
 * parameter: 'reasoning.effort'", "Reasoning is mandatory for this endpoint and cannot be disabled". Only the word is
 * no such sign: "`max_tokens` must be greater than `thinking.budget_tokens`".
 */
const NO_THINK = new RegExp(
  [
    `(?:not|n't) (?:support|accept|allow)\\b.{0,60}${THINKING}`,
    `${THINKING}.{0,60}(?:not (?:supported|permitted|allowed|available)|unsupported|mandatory|required)`,
    `(?:unsupported|not supported|unknown|unrecognized|unexpected|extra)\\b.{0,60}${THINKING}`,
    `${THINKING}.{0,60}(?:cannot|can't|can not) be (?:disabled|turned off)`,
  ].join('|'),
  'i',
);

/** A trouble with something else that thinking doesn't go with: "`temperature` is not supported when thinking is on". */
const WHILE_THINKING =
  /\b(?:when|while|with|if)\s+(?:\w+\s+)?`?(?:thinking|reasoning)`?\s+(?:is\s+)?(?:enabled|active|on)\b/gi;

/** Whether `text` says that the model with this id doesn't take the thinking field as it was sent. */
const refusesThinking = (text: string, id: string): boolean =>
  NO_THINK.test(withoutModelId(text, id).replace(WHILE_THINKING, ' '));

/**
 * Whether a refusal `error` (the server's whole answer) has to do with thinking at all, in whatever words: "thinking is
 * enabled but reasoning_content is missing", "This model only works in thinking mode". It says nothing about the next
 * request. One about size or rate goes away without a change to thinking.
 */
const namesThinking = (error: string, id: string): boolean =>
  /think|thought|reasoning/i.test(withoutModelId(error, id)) && !NOT_A_FEATURE.test(error);

/**
 * How servers say that they think and got an earlier reply without its reasoning: Moonshot "reasoning_content is missing
 * in assistant tool call message", DeepSeek "The `reasoning_content` in the thinking mode must be passed back", Claude
 * "Expected `thinking` or `redacted_thinking`, but found `tool_use`". Only these: the newest Claude models refuse to have
 * thinking turned off, which is what helps here, so any other words are taken for a trouble with the field.
 */
const LACKS_REASONING =
  /reasoning_content\W{0,3} (?:is missing|.{0,40}must be passed back)|missing \W{0,3}reasoning_content|expected \W{0,3}(?:redacted_)?thinking\W{1,3} or |must start with a thinking block/i;

/** What the words of a refusal say about thinking (ErrorDetail): of OpenRouter's, as no other gets a field for it. */
function aboutThinking(
  r: RemoteModel,
  error: string,
  id: string,
): Pick<ErrorDetail, 'namesThinking' | 'lacksReasoning'> {
  if (r.provider !== 'openrouter' || !namesThinking(error, id)) return {};
  return { namesThinking: true, lacksReasoning: LACKS_REASONING.test(error.slice(0, SEARCHED_CHARS)) };
}

/** How much of an error is searched for the model's id, which takes time with the square of a text like "a/a/a/…". */
const SEARCHED_CHARS = 2000;

/** `text` without the model's id, which can hold any word ("kimi-k2-thinking"), however much of it the server names. */
function withoutModelId(text: string, id: string): string {
  const name = (id.split('/').at(-1) ?? id).split(':')[0].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return text
    .slice(0, SEARCHED_CHARS)
    .replace(new RegExp(`(?<![\\w-])(?:[\\w.-]+/)*${name}(?:[-:@.][\\w.-]+)*(?!\\w)`, 'gi'), ' ');
}

/** The sizes llama-server puts beside the message of a refused request; builds that word it without them have these. */
function overflowFields(error: unknown): ContextOverflow {
  const { n_prompt_tokens: tokens, n_ctx: window } = (error ?? {}) as Record<string, unknown>;
  return { ...(typeof tokens === 'number' ? { tokens } : {}), ...(typeof window === 'number' ? { window } : {}) };
}

/**
 * A reply that is a web page, as a proxy in front of the server sends for a 502 or 503. Its markup would otherwise be
 * pasted into the error, so fail() says what happened instead. Only the start is checked: a JSON or plain-text error
 * never starts with a doctype or <html>.
 */
const HTML_PAGE = /^\s*<(?:!doctype|html)/i;

/**
 * The server's own words in an error reply, or undefined when it has none. OpenAI: { error: { message } }; some
 * servers { error: "…" } or { message }; NVIDIA NIM: { title, detail }. Each field is checked to be a string:
 * validation errors may carry a list or an object there instead.
 */
function errorWords(j: { error?: unknown; message?: unknown; detail?: unknown }): string | undefined {
  const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
  return (
    str(j.error) ?? str((j.error as { message?: unknown } | undefined)?.message) ?? str(j.message) ?? str(j.detail)
  );
}

/**
 * `said` with what the provider itself answered, which OpenRouter puts beside its own "Provider returned error". It is
 * for the owner to read: what kind of error it is goes by OpenRouter's words (BackendError.said), but for a picture that
 * the provider names (pictureFault).
 */
function withProvidersWords(said: string, error: unknown): string {
  const raw = (error as { metadata?: { raw?: unknown } } | undefined)?.metadata?.raw;
  if (typeof raw !== 'string' || !raw.trim() || HTML_PAGE.test(raw)) return said;
  let words = raw;
  try {
    words = errorWords(JSON.parse(raw)) ?? raw;
  } catch {}
  return said.includes(words) ? said : `${said}: ${words.slice(0, 400)}`;
}

/** The longest wait quail believes: a monthly limit. A header that says more ("Infinity", the year 9999) says nothing. */
const LONGEST_RETRY_AFTER_MS = 31 * 24 * 3600 * 1000;

/**
 * A Retry-After header in milliseconds: seconds, or the date to wait for. Undefined when it is missing, neither, or
 * longer than any limit lasts.
 */
function retryAfter(res: Response): number | undefined {
  const value = res.headers.get('retry-after')?.trim();
  if (!value) return undefined;
  const at = /^[a-z]/i.test(value) ? Date.parse(value) : Number.NaN;
  const ms = /^\d+(?:\.\d+)?$/.test(value) ? Number(value) * 1000 : Math.max(0, at - Date.now());
  return ms <= LONGEST_RETRY_AFTER_MS ? ms : undefined;
}

/** A wait as an error says it, never shorter than it is: "45 seconds", "10 minutes", "1 hour 30 minutes". */
function waitWords(ms: number): string {
  const count = (n: number, unit: string) => `${n} ${unit}${n === 1 ? '' : 's'}`;
  const seconds = Math.ceil(ms / 1000);
  if (seconds < 120) return count(seconds, 'second');
  const minutes = Math.ceil(seconds / 60);
  if (minutes < 60) return count(minutes, 'minute');
  const hours = count(Math.floor(minutes / 60), 'hour');
  return minutes % 60 ? `${hours} ${count(minutes % 60, 'minute')}` : hours;
}

/** Throws what a refused request to `model` (its id) means. */
async function fail(res: Response, r: RemoteModel, model: string): Promise<never> {
  const body = withoutOwnKey(await res.text().catch(() => ''), r.baseUrl);
  const s = res.status;
  const retryAfterMs = retryAfter(res);
  const wait = retryAfterMs ? `Try again in ${waitWords(retryAfterMs)}` : '';
  if (HTML_PAGE.test(body))
    throw new RemoteError(
      `${r.provider} answered ${s} with an HTML error page (likely a proxy in front of ${shownAddress(r.baseUrl)}).${wait && ` ${wait}.`}`,
      s,
      { retryAfterMs },
    );
  let msg = body;
  let shown = body;
  let sizes: ContextOverflow = {};
  try {
    const j = JSON.parse(body) as { error?: unknown };
    msg = errorWords(j) ?? body;
    shown = refusesRequest(s) ? withProvidersWords(msg, j.error) : msg;
    sizes = overflowFields(j.error);
  } catch {}
  if (s === 401 || s === 403) shown = msg = `${msg || 'unauthorized'} — ${refusedKeyAdvice(r)}`;
  if (s === 429)
    throw new RemoteError(
      `${r.provider} is rate-limiting requests (429)${msg ? `: ${msg.slice(0, 400)}` : ''}. ${wait || 'Wait a moment'}, or check your plan's limits.`,
      s,
      { retryAfterMs },
    );
  // llama-server's router answers a model whose server exited while loading with a bare "failed to load".
  let text = explainRouterError(`${r.provider} ${s}: ${shown.slice(0, 400)}`);
  const feature = s >= 400 && s < 500 && ![401, 403, 413, 429].includes(s) && !NOT_A_FEATURE.test(msg);
  if (feature && NO_TOOLS.test(msg)) throw new BackendError(text, 'no_tools', s);
  if (feature && refusesRequest(s) && refusesThinking(msg, model)) throw new BackendError(text, 'no_think', s);
  const overflow = s >= 400 && s < 500 ? contextOverflow(msg) : undefined;
  if (overflow)
    text += ` — the conversation is longer than this model's context window. Run /compact, or set the model's real window under [context] in config.toml so quail compacts in time.`;
  if (isBadToolCall(msg, s)) throw new BackendError(text, 'bad_tool_call', s);
  if (wait) text = `${text.replace(/\.$/, '')}. ${wait}.`;
  throw new RemoteError(text, s, {
    retryAfterMs,
    overflow: overflow && { ...overflow, ...sizes },
    ...(refusesRequest(s) ? aboutThinking(r, body, model) : {}),
    ...(shown !== msg && { said: msg }),
  });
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

/** A tool call as far as it has streamed in, with the `index` its server gave it, if any. */
interface StreamedCall {
  index?: number;
  id?: string;
  name: string;
  args: string;
  /** How far isWhole has read `args`. */
  scan: JsonScan;
  whole?: boolean;
  /** Started by a piece that repeats the name of the call before it, under the same index. */
  again?: boolean;
}

/**
 * Whether a call's arguments so far are a whole object. It reads on from where the last look stopped, since a server
 * can make it look at every piece.
 */
function isWhole(call: StreamedCall): boolean {
  call.whole ||= scanJson(call.args, call.scan) >= 0 && !call.scan.open.length;
  return call.whole;
}

/**
 * The place in `calls` of the call a streamed delta belongs to; `calls.length` when it starts a new one. OpenAI sends
 * `index` on every delta, but some servers give every parallel call the same one, and some omit it, sending `id` and
 * `name` once and then bare argument pieces. So a piece with a name and a new id starts a call too, unless it repeats
 * the name of one whose arguments aren't whole yet: some servers make up an id for every piece and name the tool again.
 * Without an id to compare, a name starts a call once the arguments of the one before are whole.
 */
function deltaSlot(
  tc: { index?: number; id?: string; function?: { name?: string } },
  calls: readonly StreamedCall[],
): number {
  const at = tc.index === undefined ? calls.length - 1 : calls.findLastIndex((c) => c.index === tc.index);
  const call = calls[at];
  if (!call) return calls.length;
  if (!call.name) return at;
  const name = tc.function?.name;
  const isSame = tc.id && call.id ? tc.id === call.id : tc.index !== undefined && !isWhole(call);
  if (!name || isSame || (name === call.name && !isWhole(call))) return at;
  return calls.length;
}

/**
 * Whether a call is only a last piece from a server that names the tool on every one: with nothing in it, or, from one
 * that gives no ids, with the whole call before it once more. A command must not run twice for that.
 */
function isRepeat(call: StreamedCall, before: StreamedCall | undefined): boolean {
  if (!call.again) return false;
  return !call.args.trim() || (!call.id && call.args.trim() === before?.args.trim());
}

/** A message, or the piece of one that a streamed chunk adds. */
interface MessagePart {
  content?: string | null;
  reasoning?: string | null;
  reasoning_content?: string | null;
  reasoning_details?: unknown;
  tool_calls?: { index?: number; id?: string; function?: { name?: string; arguments?: string } }[];
}

interface Usage extends ReportedCost {
  prompt_tokens?: number;
  completion_tokens?: number;
  prompt_tokens_details?: { cached_tokens?: number | null } | null;
  completion_tokens_details?: { reasoning_tokens?: number };
}

/** One event of the stream; `message` holds the whole reply from a server that doesn't stream. */
interface Chunk {
  error?: unknown;
  usage?: Usage;
  timings?: LlamaTimings;
  /** llama-server's, on each chunk before the first token of a reply asked for with `return_progress`. */
  prompt_progress?: unknown;
  /** `error` stands beside what came of a reply that OpenRouter didn't stream; in a stream it is the event's own. */
  choices?: { finish_reason?: string | null; delta?: MessagePart; message?: MessagePart; error?: unknown }[];
}

/**
 * How far a `prompt_progress` says the prompt is read, never past its end; undefined for one that can't be true, or
 * that has nothing to read.
 */
function promptRead(progress: unknown): { processed: number; total: number } | undefined {
  const { processed, total } = (progress ?? {}) as Record<string, unknown>;
  const isCount = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 0;
  if (!isCount(processed) || !isCount(total) || !total) return undefined;
  return { processed: Math.min(processed, total), total };
}

/** Whether an SSE event whose line ended with the stream, not with a newline, was cut in the middle. */
function isCutEvent(line: string): boolean {
  const text = line.trim();
  if (!text.startsWith('data:')) return false;
  const data = text.slice(5).trim();
  return data !== '[DONE]' && readChunk(data) === undefined;
}

function readChunk(json: string): Chunk | undefined {
  try {
    return JSON.parse(json) as Chunk;
  } catch {
    return undefined;
  }
}

/** The reply, or the error, of a server that ignores `stream: true`: its whole `body` is one JSON object. */
function wholeReply(body: string): Chunk | undefined {
  const j = body.trimStart().startsWith('{') ? readChunk(body) : undefined;
  return j?.choices || j?.error ? j : undefined;
}

/** How an error without a status says that the request is at fault, in its `code`, `type` or `status`. */
const INVALID_REQUEST = /invalid[ _](?:request|argument|prompt)|bad[ _]request/i;
/**
 * A trouble that passes, whatever else its words name ("The reasoning model is overloaded"), by its `code` or `type`
 * (server_error, rate_limit_exceeded, overloaded_error) or by its message.
 */
const PASSES =
  /(?:server|api)_error|internal (?:server )?error|rate[ _]limit|overload|unavailable|time[ds]?[ -]?out|deadline[ _]exceeded|at capacity|\bconnection\b|busy|try again/i;

/**
 * The status that the error a server sent inside its stream stands for: `code` is the one it would have answered with
 * before the stream began. Without one, the server failed (500), which may pass, unless it is known to refuse the
 * reasoning (400). A hosted one is also taken to refuse the request when its words say that this is at fault, or are
 * about thinking (a refusal of the reasoning, mostly), and don't sound like a trouble that passes.
 */
function streamStatus(r: RemoteModel, error: unknown, model: string): number {
  const code = Number((error as { code?: unknown }).code);
  if (code >= 400 && code < 600) return code;
  const said = JSON.stringify(error);
  if (refusesReasoning(said)) return 400;
  if (r.kind === 'llama-server' || PASSES.test(said)) return 500;
  return INVALID_REQUEST.test(said) || namesThinking(said, model) ? 400 : 500;
}

/** The error a server sent inside its stream, in its own words. A 400 isn't asked again (streamStatus). */
function streamError(r: RemoteModel, error: unknown, model: string): BackendError {
  const msg = errorWords({ error }) ?? JSON.stringify(error).slice(0, 400);
  const status = streamStatus(r, error, model);
  const shown = refusesRequest(status) ? withProvidersWords(msg, error) : msg;
  const text = `${r.provider}: ${shown}`;
  const overflow = contextOverflow(msg);
  if (overflow) return new RemoteError(text, 400, { overflow });
  if (isBadToolCall(msg)) return new BackendError(text, 'bad_tool_call', 500);
  return new RemoteError(text, status, {
    ...(refusesRequest(status) ? aboutThinking(r, JSON.stringify(error), model) : {}),
    said: msg,
  });
}

/**
 * `e`, sent in the stream once part of the reply had come: when it may pass, that part is worth one more try, not the
 * several a busy provider gets, since each may be paid for.
 */
const brokenOff = (e: BackendError): BackendError =>
  e.kind === 'server' || e.kind === 'rate_limit' ? new BackendError(e.message, 'stopped', e.status) : e;

/**
 * The error for a reply the provider stopped with nothing to keep: no text, or a tool call that may be half written
 * and must not run. Its own error may pass; its content filter would stop the same request again.
 */
function stoppedError(provider: string, why: ProviderStop, inCall: boolean): BackendError {
  const where = inCall ? 'in the middle of a tool call, so the call was not run' : 'before any text came through';
  if (why === 'error') return new BackendError(`${provider} stopped the reply with an error ${where}.`, 'stopped');
  return new BackendError(
    `${provider}'s content filter stopped the reply ${where}. Word your message differently, or switch to another model with /model.`,
    'bad_request',
  );
}

/** Whether an OpenRouter id is one of Anthropic's: `~anthropic/…` is an alias for a family's newest model. */
const isClaude = (id: string) => /^~?anthropic\//.test(id);

export class OpenAIBackend implements Backend {
  readonly name: string = 'openai';
  readonly caps: Capabilities = { ...NO_CAPS };

  /**
   * The provider's settings, key included. backendFor replaces them on every lookup, so a key saved with /connect,
   * or rotated, applies to the next request; each request reads them once, when it starts.
   */
  remote: RemoteModel;

  constructor(remote: RemoteModel) {
    this.remote = remote;
  }

  protected body(req: ChatRequest): Record<string, unknown> {
    const r = this.remote;
    const body: Record<string, unknown> = {
      ...r.body,
      model: req.model,
      messages: toOpenAIMessages(req.messages, {
        reasoning: req.replayThinking,
        own: r.provider === 'openrouter' ? req.ownReasoning : undefined,
        picturesFollow: picturesFollowResults(r),
      }),
      stream: true,
      stream_options: { include_usage: true },
    };
    if (req.tools?.length) body.tools = req.tools;
    if (req.temperature !== undefined) body.temperature = req.temperature;
    // top_k, min_p and repeat_penalty are not OpenAI's. llama-server takes them all, OpenRouter the first two.
    if (req.sampling?.topP !== undefined) body.top_p = req.sampling.topP;
    if (req.sampling?.topK !== undefined) body.top_k = req.sampling.topK;
    if (req.sampling?.minP !== undefined) body.min_p = req.sampling.minP;
    if (req.sampling?.presencePenalty !== undefined) body.presence_penalty = req.sampling.presencePenalty;
    if (req.sampling?.repeatPenalty !== undefined) body.repeat_penalty = req.sampling.repeatPenalty;
    if (req.seed !== undefined) body.seed = req.seed;
    if (req.maxTokens !== undefined) body.max_tokens = req.maxTokens;
    if (req.format) body.response_format = { type: 'json_schema', json_schema: { name: 'output', schema: req.format } };
    if (r.provider === 'openrouter' && req.think !== undefined)
      body.reasoning = !req.think
        ? { enabled: false }
        : typeof req.think === 'string'
          ? { effort: req.think }
          : { enabled: true };
    if (r.provider === 'openrouter' && req.cacheKey) {
      // Keeps a conversation with the one of the model's hosts that has it cached, from its first reply on.
      body.session_id = req.cacheKey;
      // Claude caches only when asked, at a quarter more for what it stores. A format is part of its prompt: with one
      // (a summary, a report) it finds nothing the chat stored, and nobody would read what this request stores.
      // What the owner set in the provider's `body` (a longer `ttl`) stays.
      if (isClaude(req.model) && !req.format) body.cache_control ??= { type: 'ephemeral' };
    }
    return body;
  }

  protected url(): string {
    return `${this.remote.baseUrl}/chat/completions`;
  }

  /**
   * Whether the server has to load the model before it can answer `req`: asked before sending, since its reply doesn't
   * say. False for a server that keeps its models loaded, as a hosted one does, and when it can't be told.
   */
  protected async loadsModelFor(_req: ChatRequest): Promise<boolean> {
    return false;
  }

  async *chat(req: ChatRequest): AsyncGenerator<BackendEvent> {
    const r = this.remote;
    const started = Date.now();
    if (req.signal?.aborted) throw abortError();
    const reloaded = await this.loadsModelFor(req);
    let res: Response;
    try {
      res = await fetch(this.url(), {
        method: 'POST',
        headers: headers(r),
        body: JSON.stringify(this.body(req)),
        signal: req.signal,
        redirect: redirectFor(req.holdsMoney),
      });
    } catch (e) {
      if (isAbort(e, req.signal)) throw abortError();
      if (e instanceof BackendError) throw e;
      const passedOn = redirectRefused(e, serverAt(r), req.holdsMoney);
      if (passedOn) throw passedOn;
      const timeout = timeoutPhase(e);
      const failed = timeout
        ? timeoutError(serverAt(r), timeout, addressSetting(r))
        : new BackendError(`Can't reach ${serverAt(r)}.`, 'unavailable', undefined, connectCode(e));
      if (mayHaveArrived(e)) failed.cost = requestCost(r, {});
      throw failed;
    }
    if (!res.ok || !res.body) await fail(res, r, req.model);

    const split = new ThinkSplitter();
    const calls: StreamedCall[] = [];
    let details: ReasoningDetail[] | undefined;
    let content = '';
    let thinking = '';
    const retract = (start: string, dropped = 0) => {
      content = content.slice(start.length + dropped);
      thinking += start;
    };
    let usage: Usage = {};
    let timings: LlamaTimings | undefined;
    let finish: string | undefined;
    let sawDone = false;
    let sawDelta = false;
    /** What the provider said went wrong, when it said so with the end of a reply that had begun. */
    let failure: BackendError | undefined;
    // The server splits reasoning out itself (llama-server --jinja, OpenRouter), so tags in content are the answer's own text.
    let nativeReasoning = false;
    let ttft = 0;
    const decoder = new TextDecoder();
    let pending = '';
    // Everything before the first event: the whole reply, when the server doesn't stream.
    let body = '';
    let streamed = false;

    const hasReply = () => !!(content || thinking || calls.length || details?.length);

    const handle = function* (j: Chunk): Generator<BackendEvent> {
      if (r.kind === 'llama-server' && j.prompt_progress !== undefined && !hasReply()) {
        const read = promptRead(j.prompt_progress);
        if (read) yield { type: 'reading', ...read };
      }
      if (j.usage) usage = { ...usage, ...j.usage };
      if (j.timings) timings = j.timings;
      const choice = j.choices?.[0];
      if (choice?.finish_reason) finish = choice.finish_reason;
      if (choice?.delta) sawDelta = true;
      // A server that streams deltas may still end with the whole message: that would be the reply a second time.
      const d = choice?.delta ?? (sawDelta ? undefined : choice?.message);
      if (d) yield* add(d, !!choice?.delta);
      const error = j.error ?? choice?.error;
      if (!error) return;
      const e = streamError(r, error, req.model);
      // Before any of the reply, it is the answer to the request, as its status would have been.
      if (!hasReply()) throw e;
      if (e.overflow || e.kind === 'bad_tool_call' || r.kind === 'llama-server') throw e;
      failure = brokenOff(e);
      if (finish !== 'error' && !choice?.error) throw failure;
      finish = 'error';
    };

    /** Adds a piece of the reply. */
    const add = function* (d: MessagePart, delta: boolean): Generator<BackendEvent> {
      if (!ttft && delta && (d.content || d.reasoning || d.reasoning_content || d.tool_calls))
        ttft = Date.now() - started;
      const reasoning = d.reasoning ?? d.reasoning_content;
      if (reasoning) {
        nativeReasoning = true;
        thinking += reasoning;
        yield { type: 'thinking', text: reasoning };
      }
      if (r.provider === 'openrouter' && Array.isArray(d.reasoning_details)) {
        details ??= [];
        if (delta) joinDetails(details, d.reasoning_details);
        else details.push(...d.reasoning_details); // a whole message has whole entries
        // Reasoning that is only for the provider to read is part of the reply too, which nothing else shows yet.
        if (!reasoning && d.reasoning_details.length) yield { type: 'progress' };
      }
      if (d.content && nativeReasoning) {
        content += d.content;
        yield { type: 'text', text: d.content };
      } else if (d.content) {
        const s = split.push(d.content);
        if (s.retract) retract(s.retract, s.dropped);
        if (s.thinking) {
          thinking += s.thinking;
          yield { type: 'thinking', text: s.thinking };
        }
        if (s.text) {
          content += s.text;
          yield { type: 'text', text: s.text };
        }
      }
      let args = '';
      let drafted: DraftedCall | undefined;
      for (const tc of d.tool_calls ?? []) {
        const i = deltaSlot(tc, calls);
        const before = calls[i - 1];
        const again = !!tc.function?.name && before?.name === tc.function.name && before.index === tc.index;
        calls[i] ??= { index: tc.index, name: '', args: '', scan: scanFrom(0), again };
        if (tc.id) calls[i].id = tc.id;
        // Some servers repeat the whole name on every delta, so only append a name that isn't already the call's name.
        if (tc.function?.name && calls[i].name !== tc.function.name) calls[i].name += tc.function.name;
        if (tc.function?.arguments) {
          calls[i].args += tc.function.arguments;
          args += tc.function.arguments;
        }
        drafted = { index: i, name: calls[i].name, args: calls[i].args };
      }
      if (d.tool_calls?.length) yield { type: 'progress', args, ...(drafted ? { call: drafted } : {}) };
    };

    /** `e`, which ends the reply, with what the request cost: a provider charges for a reply that breaks off too. */
    const charged = (e: BackendError): BackendError => {
      e.cost = requestCost(r, usage);
      return e;
    };
    /** Whether the provider did any work. Its error in place of a reply is its answer, as its status would have been. */
    const begun = () => hasReply() || requestCost(r, usage).costUsd !== undefined;

    const reader = res.body!.getReader();
    const onAbort = () => void reader.cancel().catch(() => {});
    req.signal?.addEventListener('abort', onAbort, { once: true });
    try {
      for (;;) {
        const { done, value } = await reader.read();
        pending += done ? decoder.decode() : decoder.decode(value, { stream: true });
        const lines = pending.split('\n');
        // The last piece may be a line still arriving. Once the stream ends it is a whole line without its newline, or
        // a line cut in the middle, which is dropped: the reply is then cut off too, unless it had finished already.
        pending = done ? '' : (lines.pop() ?? '');
        const unfinished = done ? lines.pop() : undefined;
        if (unfinished && !isCutEvent(unfinished)) lines.push(unfinished);
        for (const line of lines) {
          const t = line.trim();
          if (!t.startsWith('data:')) {
            // Comments keep a queued request alive. A llama-server has no such queue: one that sends no reply hangs.
            if (t.startsWith(':') && r.kind !== 'llama-server') yield { type: 'waiting' };
            if (!streamed && (body.trim() || !t.startsWith(':'))) body += `${line}\n`;
            continue;
          }
          streamed = true;
          const data = t.slice(5).trim();
          if (data === '[DONE]') {
            sawDone = true;
            continue;
          }
          yield* handle(JSON.parse(data));
        }
        if (done) break;
      }
      const whole = streamed ? undefined : wholeReply(body);
      if (whole) {
        yield* handle(whole);
        sawDone = true;
      }
    } catch (e) {
      if (isAbort(e, req.signal)) throw abortError();
      if (e instanceof BackendError) throw begun() ? charged(e) : e;
      if (e instanceof SyntaxError)
        throw charged(new BackendError(`${r.provider} sent a reply quail couldn't read: ${e.message}`, 'server'));
      const timeout = timeoutPhase(e);
      if (timeout) throw charged(timeoutError(serverAt(r), timeout, addressSetting(r)));
      throw charged(truncatedError(r.provider, (e as Error)?.message)); // the connection dropped mid-reply ("terminated")
    } finally {
      req.signal?.removeEventListener('abort', onAbort);
    }
    if (req.signal?.aborted) throw abortError();
    // Servers end a reply with a finish_reason, [DONE] or both; a stream with neither was cut off.
    if (!finish && !sawDone) throw charged(truncatedError(r.provider));
    const tail = split.push('', true);
    if (tail.retract) retract(tail.retract, tail.dropped);
    if (tail.thinking) thinking += tail.thinking;
    if (tail.text) {
      content += tail.text;
      yield { type: 'text', text: tail.text };
    }

    const named = calls.filter((c, i) => c.name && !isRepeat(c, calls[i - 1]));
    const stopped = providerStop(finish);
    if (stopped && (named.length || !content.trim()))
      throw charged(failure ?? stoppedError(r.provider, stopped, named.length > 0));
    const read = named.map((c) => readArguments(c.args));
    const toolCalls: ToolCall[] = named.map((c, i) => ({ function: { name: c.name, arguments: read[i] ?? {} } }));
    // Only the last call can have been cut off by the token limit; its raw text is what a salvage reads.
    const last = finish === 'length' ? named.length - 1 : -1;
    const cutOff = named[last] ? { cutOffArguments: named[last].args } : {};
    const unread = named.map((c, i) => (read[i] || i === last ? undefined : c.args));
    const own = readDetails(details);
    const raw = {
      ...cutOff,
      ...(unread.some((args) => args !== undefined) ? { unreadArguments: unread } : {}),
      ...(own ? { reasoningDetails: own } : {}),
    };

    const wallMs = Date.now() - started;
    const ttftMs = ttft || wallMs;
    const known = `${r.provider}/${req.model}`; // the model's name in calibration.json
    const reply = { content, thinking, tool_calls: toolCalls };
    const decoded = timings?.predicted_n ?? (usage.completion_tokens || undefined);
    const decodeTokens = decoded ?? estimateReply(known, reply);
    const reasoningReported = usage.completion_tokens_details?.reasoning_tokens;
    const base = {
      backend: this.name,
      decodeTokens,
      ...(decoded === undefined ? { decodeEstimated: true as const } : {}),
      reasoningTokens: reasoningReported ?? reasoningShare(decodeTokens, thinking, content, toolCalls),
      loadMs: 0,
      reloaded,
      wallMs,
      ttftMs,
      doneReason: finish,
      ...requestCost(r, usage),
    };
    if (timings) {
      // llama-server: prompt_n is what it evaluated, cache_n what it reused.
      const cached = timings.cache_n ?? 0;
      const evaluated = timings.prompt_n ?? 0;
      const prefillMs = timings.prompt_ms ?? 0;
      yield {
        type: 'done',
        content,
        thinking,
        toolCalls,
        ...raw,
        metrics: {
          ...base,
          promptTokens: cached + evaluated,
          cachedTokens: cached,
          cachedEstimated: false,
          evaluatedTokens: evaluated,
          prefillMs,
          // The server times the prompt from when the model is there, so the rest of the wait was the load.
          loadMs: reloaded ? Math.max(0, ttftMs - prefillMs) : 0,
          decodeMs: timings.predicted_ms ?? 0,
          ...(timings.draft_n !== undefined
            ? { draftProposed: timings.draft_n, draftAccepted: timings.draft_n_accepted ?? 0 }
            : {}),
        },
      };
      return;
    }
    // No prompt is 0 tokens long: a 0 is a server that doesn't count, like a missing usage.
    const promptTokens = usage.prompt_tokens || estimatePrompt(known, req);
    const cached = usage.prompt_tokens_details?.cached_tokens ?? undefined;
    const decodeMs = ttft ? wallMs - ttft : 0;
    yield {
      type: 'done',
      content,
      thinking,
      toolCalls,
      ...raw,
      metrics: {
        ...base,
        promptTokens,
        ...(usage.prompt_tokens ? {} : { promptEstimated: true }),
        cachedTokens: cached ?? 0,
        cachedEstimated: cached === undefined,
        ...(cached === undefined ? { cacheUnknown: true } : {}),
        evaluatedTokens: promptTokens - (cached ?? 0),
        prefillMs: ttft, // a hosted API only lets us see time to first token
        decodeMs,
      },
    };
  }
}

export async function remoteEmbed(
  r: RemoteModel,
  input: string[],
  holdsMoney: boolean,
): Promise<number[][] | undefined> {
  try {
    const res = await fetch(`${r.baseUrl}/embeddings`, {
      method: 'POST',
      headers: headers(r),
      body: JSON.stringify({ model: r.id, input }),
      redirect: redirectFor(holdsMoney),
    });
    if (!res.ok) return undefined;
    const j = (await res.json()) as { data: { embedding: number[]; index: number }[] };
    return [...j.data].sort((a, b) => a.index - b.index).map((d) => d.embedding);
  } catch {
    return undefined;
  }
}
