import type { Message, Tool, ToolCall } from 'ollama';
import type { DataKind } from '../autonomy/label';
import { beforeModelUse, startUse, whileUsing } from '../models/inuse';
import type { Paid } from '../util/cost';
import { untilStopped, within } from '../util/within';
import {
  abortError,
  type Backend,
  BackendError,
  type DraftedCall,
  isAbort,
  providerStop,
  type RequestMetrics,
  refusesRequest,
  type Sampling,
  type Think,
  wasCut,
} from './backend';
import { LlamaServerBackend } from './llamaserver';
import { modelServer, noteModelUse } from './modeluse';
import {
  briefOllamaClient,
  mapOllamaError,
  OllamaBackend,
  OllamaUnavailable,
  ollamaClient,
  ollamaClientFor,
  ollamaModelsAt,
} from './ollama';
import { OpenAIBackend, remoteEmbed } from './openai';
import {
  costOfFailed,
  noteOllamaModel,
  noteServer,
  ollamaLoads,
  type RemoteModel,
  remoteModel,
  runsHere,
  surelyHere,
  whereToAsk,
} from './providers';
import type { ReasoningDetail, SentReasoning } from './reasoningdetails';
import { pastReload } from './reloadgate';
import { onceThereIsRoom } from './routerbusy';
import { type Carried, KeptBack, keptBack } from './share';
import { MONEY_STAYS_HERE, mustStayHere } from './stayshere';
import { splitSecondReasoning, THINK_CLOSE } from './thinktag';
import { type KnownTools, resolveToolName, type ToolParameters } from './toolnames';
import { extractEditBlocks, extractToolCalls, ToolCallFilter, withoutCalls } from './toolparse';

export type { Message, RequestMetrics, Think, Tool, ToolCall };
export { BackendError, OllamaUnavailable };

export interface Stats {
  promptTokens: number;
  evalTokens: number;
  tokensPerSec: number;
  seconds: number;
  /** Everything the server told us about this request (cache reuse, prefill, decode, load). */
  metrics: RequestMetrics;
  /** Tool calls that had to be recovered from the reply text (the model didn't use the native field). */
  recoveredCalls: number;
  /** The calls that weren't offered, since a `</think>` after them says the model may only have thought of them. */
  thoughtOf?: ToolCall[];
  /** The reply was cut short, and a call it held as text was left out of the message: it may be empty for that. */
  leftOutCall?: true;
  /** The last tool call's raw, unfinished arguments, when the reply ended for length (see BackendEvent 'done'). */
  cutOffArguments?: string;
  /** The raw argument text of each call that could not be read, by its place in the message (see BackendEvent 'done'). */
  unreadArguments?: (string | undefined)[];
}

export type StreamEvent =
  | { type: 'thinking'; text: string }
  | { type: 'text'; text: string }
  /**
   * Generation goes on with nothing to show (tool-call arguments streaming, as `args`): keeps the watchdog from
   * tripping on a stall, and lets it see a call that repeats itself. `call` is the call being written.
   */
  | { type: 'progress'; args?: string; call?: DraftedCall }
  /**
   * A hosted provider is alive but has nothing of the reply yet: the watchdog waits longer for it than for silence.
   * With `forRoom` the model hasn't been given the request yet, so its time to answer starts again (see
   * onceThereIsRoom). `notice` is what to tell the owner of that, once.
   */
  | { type: 'waiting'; forRoom?: true; notice?: string }
  /** How far a llama-server has read the prompt (see BackendEvent): nothing of the reply. */
  | { type: 'reading'; processed: number; total: number }
  /** `reasoningDetails` (see BackendEvent 'done') stand apart from the message, which goes on to clients. */
  | { type: 'done'; message: Message; stats: Stats; reasoningDetails?: ReasoningDetail[] };

export interface ChatOptions {
  model: string;
  messages: Message[];
  /**
   * What of the owner's private data can be in this request, so that it doesn't go to a model that may not have it (see
   * keptFrom). Everyone who makes a request says it. Undefined, written out, where nothing of theirs can be in it.
   */
  carries: Carried | undefined;
  tools?: Tool[];
  think?: Think;
  /** Omit to let the server (or a pinned Modelfile) decide; a changed value reloads the model on Ollama. */
  numCtx?: number;
  keepAlive?: string;
  temperature?: number;
  /** Sampler settings beyond the temperature (top-p, top-k, min-p, the penalties), sent only when set. */
  sampling?: Sampling;
  /** Sampling seed, sent only when set: `quail eval --runs` gives each repeat its own. */
  seed?: number;
  format?: object;
  maxTokens?: number;
  /** Send each assistant message's reasoning back to the server. */
  replayThinking?: boolean;
  /** Reasoning that goes back to the hosted model that wrote it (ChatRequest.ownReasoning). */
  ownReasoning?: SentReasoning;
  /**
   * Called when the server refused the request and answers it without `ownReasoning`, so that it was the reasoning. Not
   * when it fails without it too.
   */
  onReasoningRefused?: () => void;
  /**
   * Called when the server answers the request without `ownReasoning`, but had something else against it: nothing of
   * the reasoning went this time, and nothing speaks against sending it with the next request.
   */
  onReasoningLeftOut?: () => void;
  /**
   * Called when the server refused the request in words about thinking and answers it with thinking `off`, or else as
   * the model does by itself, the field left out. Not when that is remembered for the model, which happens once.
   */
  onThinkingRefused?: (refusal: BackendError, off: boolean) => void;
  /**
   * What a refusal says about pictures that the caller can go on without: it names them (`refused`), or gives no reason
   * (`unexplained`). One that names them isn't tried again here without something else, and of two refusals the caller
   * gets the one that says more about them.
   */
  blamesPicture?: (e: BackendError) => 'refused' | 'unexplained' | undefined;
  templateKwargs?: Record<string, unknown>;
  /** Tools the model may call that aren't declared (the long tail): recognized when written as text. */
  extraTools?: Tool[];
  /** Refuse a prompt longer than the window instead of cutting its start (ChatRequest.refuseTooLong). */
  refuseTooLong?: boolean;
  /** The conversation this request goes on with, for a hosted provider's cache (ChatRequest.cacheKey). */
  cacheKey?: string;
  signal?: AbortSignal;
  /**
   * Whether the conversation this text comes from holds the owner's money records (Session.holdsMoney): then it only
   * goes to a model on this Mac. Required, so that a new caller has to say.
   */
  holdsMoney: boolean;
}

/** @deprecated use ollamaClient; kept for callers outside the backend layer. */
export const ollama = ollamaClient;

const backends = new Map<string, Backend>();

/**
 * The backend that serves `model`, and the id it knows the model by. Backends are kept per server for what they
 * learn (llama-server's /props, Ollama's templates), but a provider's key and headers are read again on every call:
 * a key saved with /connect, or rotated, must not wait for a restart. The key is never part of the cache key.
 */
export function backendFor(host: string, model: string): { backend: Backend; id: string; remote?: RemoteModel } {
  const remote = remoteModel(model);
  const key = remote ? `${remote.kind}:${remote.provider}:${remote.baseUrl}` : `ollama:${host}`;
  let backend = backends.get(key);
  if (!backend) {
    backend = remote
      ? remote.kind === 'llama-server'
        ? new LlamaServerBackend(remote)
        : new OpenAIBackend(remote)
      : new OllamaBackend(host);
    backends.set(key, backend);
  } else if (remote && backend instanceof OpenAIBackend) backend.remote = remote;
  return { backend, id: remote ? remote.id : model, remote };
}

/** Which kind of server holds `model`, by the same lookup `backendFor` makes: its provider, else Ollama. */
export function providerKind(model: string): 'llama-server' | 'openrouter' | 'ollama' | 'other' {
  const remote = remoteModel(model);
  if (!remote) return 'ollama';
  if (remote.kind === 'llama-server') return 'llama-server';
  return remote.provider === 'openrouter' ? 'openrouter' : 'other';
}

/** Models that rejected a feature this process; we stop sending it. */
const noThink = new Set<string>();
/** Models that refused `reasoning: { enabled: false }` (mandatory reasoning): they can't be turned off. */
const alwaysThinksSet = new Set<string>();

/** Whether `model` is known to reason whatever is asked, so Off isn't a choice for it. */
export function alwaysThinks(model: string): boolean {
  return alwaysThinksSet.has(model);
}

/** Records that `model` can't have thinking turned off. */
export function rememberAlwaysThinks(model: string): void {
  alwaysThinksSet.add(model);
}

/** Forgets what this process learned about thinking per model (for test isolation). */
export function forgetThinkMarks(): void {
  noThink.clear();
  alwaysThinksSet.clear();
}
const noTools = new Set<string>();

/** How long a server may take to say where its models run, in ms, before one it hasn't named counts as elsewhere. */
const WHERE_LIMIT_MS = 5000;

/**
 * Asks a server that whereToAsk or placesToAsk gave where its models run. An Ollama says so of each by name. Any other
 * server doesn't know the question, which is an answer too (noteServer): at its path, when it has one, and at its root.
 * One that fails, or answers too late or not at all, has said neither.
 */
export async function askWhereModelsRun(ollamaHost: string, server: string): Promise<void> {
  // Its address without a path, which most have none of. Ollama's own can be set without a scheme.
  const [root] = /^(?:\w+:\/\/)?[^/]+/.exec(server) ?? [server];
  for (const address of new Set([server, root])) {
    const models = await ollamaModelsAt(address, WHERE_LIMIT_MS);
    if (!models) return;
    if (models === 'no Ollama') continue;
    for (const m of models) noteOllamaModel(ollamaHost, server, m.name, m);
    noteServer(server, true);
    return;
  }
  noteServer(server, false);
}

/**
 * Whether `model` runs on this Mac for certain (surelyHere): the server there is asked first where one runs that it
 * hasn't said yet, and while nobody has said, the model counts as elsewhere.
 */
export async function runsOnThisMac(host: string, model: string, signal?: AbortSignal): Promise<boolean> {
  const server = whereToAsk(host, model);
  if (server !== undefined) await within(WHERE_LIMIT_MS, askWhereModelsRun(host, server), signal);
  return surelyHere(host, model);
}

/**
 * The kinds of `carries` that `model` may not have. A model on this Mac may have them all (runsOnThisMac). It
 * answers at once for a request that holds nothing to keep back, as all do while the assistant is off.
 */
export async function keptFrom(
  host: string,
  model: string,
  carries: Carried | undefined,
  signal?: AbortSignal,
): Promise<DataKind[]> {
  if (!carries || !keptBack(false, carries).length) return [];
  return keptBack(await runsOnThisMac(host, model, signal), carries);
}

/**
 * The door every request to a model goes through (`embed` is the other one, and generate_image has its own): it throws
 * KeptBack for one that holds what the model may not have. Those who make requests check before, to say it better or to
 * leave a part out. This asks again, so that one who forgot, or a model that changed meanwhile, sends nothing.
 */
async function checkDoor(
  host: string,
  { model, carries, signal }: Pick<ChatOptions, 'model' | 'carries' | 'signal'>,
): Promise<void> {
  const kinds = await keptFrom(host, model, carries, signal);
  if (!kinds.length) return;
  signal?.throwIfAborted(); // Ollama may not have had the time to say that the model is here
  throw new KeptBack(kinds, model);
}

/** What a request to `model` carries of `tools`: none once its server said that it takes none. */
export const toolsSentTo = (model: string, tools: Tool[] | undefined): Tool[] | undefined =>
  tools?.length && !noTools.has(model) ? tools : undefined;

/** One request to `o.model`, as its reply arrives. While /tune reloads a local model, a request to one waits for it. */
export async function* chatStream(host: string, o: ChatOptions): AsyncGenerator<StreamEvent> {
  await checkDoor(host, o);
  // `streamed` refuses it for money records, by what the server says here of the model.
  if (o.holdsMoney && !(await runsOnThisMac(host, o.model, o.signal))) o.signal?.throwIfAborted();
  yield* pastReload(o.model, o.signal, () => onceThereIsRoom(o.model, o.signal, () => noted(host, o)));
}

/** The request, once it may have the model, and noted for the other quails on this Mac while it is out. */
async function* noted(host: string, o: ChatOptions): AsyncGenerator<StreamEvent> {
  await beforeModelUse(o.model, o.signal);
  const end = await startUse(o.model, o.signal);
  try {
    yield* streamed(host, o);
  } finally {
    end();
  }
}

/**
 * The request itself. `onThinkingLeftOut` hears when it got its answer only without the thinking that was asked for. The
 * `isLast` try is one with thinking turned off for it, which is not asked again when that is refused as well.
 */
async function* streamed(
  host: string,
  o: ChatOptions,
  onThinkingLeftOut?: () => void,
  isLast = false,
): AsyncGenerator<StreamEvent> {
  // Every chat request leaves through here, whoever makes it, so this is the check that nothing gets around.
  if (mustStayHere(host, o.model, o.holdsMoney)) throw new Error(MONEY_STAYS_HERE);
  const { backend, id, remote } = backendFor(host, o.model);
  noteModelUse(modelServer(host, remote), o.model);
  // Off is not sent to a model that can't be turned off: it would be refused.
  const unsendable = noThink.has(o.model) || (o.think === false && alwaysThinksSet.has(o.model));
  const useThink = o.think !== undefined && !unsendable ? o.think : undefined;
  const useTools = toolsSentTo(o.model, o.tools);
  let emitted = false;
  // With tools on, a call the model writes as text is held back from the stream, so its wrapper never shows.
  const known = knownTools(useTools && [...useTools, ...(o.extraTools ?? [])]);
  const filter = useTools ? new ToolCallFilter(known) : undefined;
  try {
    for await (const ev of backend.chat({
      model: id,
      messages: o.messages,
      tools: useTools,
      think: useThink,
      numCtx: o.numCtx,
      keepAlive: o.keepAlive,
      temperature: o.temperature,
      sampling: o.sampling,
      seed: o.seed,
      format: o.format,
      maxTokens: o.maxTokens,
      replayThinking: o.replayThinking,
      ownReasoning: o.ownReasoning,
      refuseTooLong: o.refuseTooLong,
      holdsMoney: o.holdsMoney,
      cacheKey: o.cacheKey,
      templateKwargs: o.templateKwargs,
      signal: o.signal,
    })) {
      if (ev.type === 'waiting' || ev.type === 'reading') {
        yield ev;
        continue;
      }
      if (ev.type !== 'done') {
        emitted = true;
        if (ev.type !== 'text' || !filter) {
          yield ev;
          continue;
        }
        const text = filter.push(ev.text);
        // Held text still shows the model is working: the watchdog must not take it for a stall.
        yield text ? { type: 'text', text } : { type: 'progress' };
        continue;
      }
      const m = ev.metrics;
      // A reply the length limit or the provider cut may lack more of a call than its last bracket.
      const ended = !wasCut(m.doneReason);
      const { message, recovered, thoughtOf, leftOutCall } = assistantMessage(
        ev.content,
        ev.thinking,
        ev.toolCalls,
        known,
        { ended, stopped: !!providerStop(m.doneReason) },
      );
      const tail = filter?.finish(recovered > 0, ended, !ev.thinking);
      if (tail) yield { type: 'text', text: tail };
      const decodeSec = m.decodeMs / 1000;
      yield {
        type: 'done',
        message,
        stats: {
          promptTokens: m.promptTokens,
          evalTokens: m.decodeTokens,
          tokensPerSec: decodeSec > 0 ? m.decodeTokens / decodeSec : 0,
          seconds: m.wallMs / 1000,
          metrics: m,
          recoveredCalls: recovered,
          ...(thoughtOf?.length ? { thoughtOf } : {}),
          ...(leftOutCall ? { leftOutCall } : {}),
          ...(ev.cutOffArguments !== undefined ? { cutOffArguments: ev.cutOffArguments } : {}),
          ...(ev.unreadArguments ? { unreadArguments: ev.unreadArguments } : {}),
        },
        ...(ev.reasoningDetails ? { reasoningDetails: ev.reasoningDetails } : {}),
      };
    }
  } catch (e) {
    if (isAbort(e, o.signal)) {
      // What was held back is the answer's too, but for a call in it.
      const tail = filter?.finish(false, false, true);
      if (tail) yield { type: 'text', text: tail };
      throw abortError();
    }
    // Retry without what the server refused, only if nothing was streamed yet. What is remembered of it waits for the
    // reply: words about thinking can stand in an error about anything.
    if (!emitted && e instanceof BackendError) {
      if (e.kind === 'no_tools' && useTools) {
        noTools.add(o.model);
        // Reasoning holds only for the tools it was written with. What comes with this reply is written without them,
        // which the caller, who keeps it with the request it made, doesn't know: so there is nothing to send back.
        for await (const ev of streamed(host, { ...o, ownReasoning: undefined }, onThinkingLeftOut, isLast))
          yield ev.type === 'done' && ev.reasoningDetails ? { ...ev, reasoningDetails: [] } : ev;
        return;
      }
      if (e.kind === 'no_think' && useThink !== undefined && !isLast) {
        // Off refused: the model reasons whatever is asked. A level refused: it takes no thinking field at all.
        const refusers = useThink === false ? alwaysThinksSet : noThink;
        let wasReasoning = false; // it took the reasoning out of the request to get an answer
        const onReasoningRefused = () => {
          wasReasoning = true;
          o.onReasoningRefused?.();
        };
        const retry = streamed(host, { ...o, think: undefined, onReasoningRefused });
        return yield* onceAnswered(retry, () => {
          onThinkingLeftOut?.();
          if (!wasReasoning) refusers.add(o.model);
        });
      }
      const isPicture = o.blamesPicture?.(e) === 'refused';
      const orElse: Refusal = { first: e, blamesPicture: o.blamesPicture };
      // Any reason a refusal gives may be about the reasoning: each provider words its own.
      if (refusesRequest(e.status) && !e.overflow && !isPicture && o.ownReasoning?.size) {
        let wasThinking = false; // without the reasoning it was refused as well, until the thinking field was gone too
        const retry = streamed(host, { ...o, ownReasoning: undefined }, () => {
          wasThinking = true;
        });
        return yield* onceAnswered(
          retry,
          () => (wasThinking ? o.onReasoningLeftOut : o.onReasoningRefused)?.(),
          orElse,
        );
      }
      // Some can't do without thinking, or not with this level, and say so in words of their own. Without the field this
      // request gets its answer; the next one may do with it, so nothing is marked. One that wants the reasoning of an
      // earlier step, which is gone, may think without the field too, so there thinking is turned off.
      if (e.namesThinking && !e.overflow && !isPicture && useThink !== undefined && !isLast) {
        const off = !!useThink && !!e.lacksReasoning && !alwaysThinksSet.has(o.model);
        const retry = streamed(host, { ...o, think: off ? false : undefined }, undefined, true);
        return yield* onceAnswered(
          retry,
          () => {
            onThinkingLeftOut?.();
            o.onThinkingRefused?.(e, off);
          },
          orElse,
        );
      }
    }
    throw e;
  }
}

/** The error a request got that is tried again with something left out, for when the server refuses that as well. */
interface Refusal extends Pick<ChatOptions, 'blamesPicture'> {
  first: BackendError;
}

/**
 * Which error to throw when a request was refused, and refused again with something left out. What it lacked then may be
 * the trouble the second time, or the second error is the real one, which can't be told: the owner gets both. But a
 * refusal that lets the caller go on without a picture is thrown as it is, so that the caller knows it by its words: a
 * server that refuses the reasoning and the picture names one at a time, and with the other alone every later message
 * would fail like this one.
 */
function moreTelling({ first, blamesPicture }: Refusal, second: BackendError): BackendError {
  const [atFirst, then] = [blamesPicture?.(first), blamesPicture?.(second)];
  if (then === 'refused' || (then && !atFirst)) return second;
  return atFirst ? first : bothRefusals(first, second);
}

/**
 * `stream`, with `then` called before the first of its reply: the server took the request. With `refusal`, it is a try
 * at the request that got that error, with something left out; when it is refused too, moreTelling has the error.
 */
async function* onceAnswered(
  stream: AsyncGenerator<StreamEvent>,
  then: () => unknown,
  refusal?: Refusal,
): AsyncGenerator<StreamEvent> {
  let answered = false;
  try {
    for await (const ev of stream) {
      if (!answered && ev.type !== 'waiting' && ev.type !== 'reading') {
        answered = true;
        then();
      }
      yield ev;
    }
  } catch (e) {
    // One that is too long is told as that: the turn makes room for it and asks again.
    const refusedToo = !answered && e instanceof BackendError && refusesRequest(e.status) && !e.overflow;
    throw refusal && refusedToo ? moreTelling(refusal, e) : e;
  }
}

/**
 * The error of a request that was refused twice: the first, about what the owner asked, then the other if it differs.
 * It keeps both, since what either says about a picture can't be told from the two texts in one (pictureFault).
 */
function bothRefusals(first: BackendError, then: BackendError): BackendError {
  const words = (e: BackendError) => e.message.replace(/^\S+(?: \d{3})?: /, '');
  const [tellsBoth] = [then, first].filter((e) => e.message.includes(words(e === then ? first : then)));
  const joined = `${first.message.replace(/\.$/, '')} — quail asked again in another way and got: ${then.message}`;
  const refusals = [first, then].flatMap((e) => e.refusals ?? [e]);
  return new BackendError(tellsBoth?.message ?? joined, first.kind, first.status, undefined, { refusals });
}

/** The tools a reply may call, each with the arguments it takes; none when the request declares no tools. */
function knownTools(tools: Tool[] = []): Map<string, ToolParameters | undefined> {
  return new Map(tools.map((t) => [t.function.name!, t.function.parameters as ToolParameters | undefined]));
}

/**
 * A native call under the declared name of the tool it spells another way (Read_File, functions.read_file), so that
 * everything that reads the stored call by name (a reopened transcript, /retry) finds the tool, and a hosted API that
 * refuses a dot in a name takes the conversation back: functions.bash becomes run_command for that reason. A plain
 * alias (bash) stays as the model wrote it: its result says which tool ran.
 */
function underDeclaredName(call: ToolCall, known: KnownTools): ToolCall {
  const { name, calledAs } = resolveToolName(call.function.name, known);
  const plainAlias = calledAs && /^[\w-]+$/.test(calledAs);
  return plainAlias || name === call.function.name ? call : { ...call, function: { ...call.function, name } };
}

/** The calls a reply makes in its text, and the text without them (see extractToolCalls and extractEditBlocks). */
function writtenCalls(content: string, known: KnownTools, o: { ended: boolean; mayReason?: boolean }) {
  const found = extractToolCalls(content, known, o);
  return found.calls.length || !known.has('edit_file') ? found : extractEditBlocks(content, o.mayReason);
}

function assistantMessage(
  content: string,
  thinking: string,
  toolCalls: ToolCall[],
  known: Map<string, ToolParameters | undefined>,
  { ended, stopped }: { ended: boolean; stopped: boolean },
): { message: Message; recovered: number } & Pick<Stats, 'thoughtOf' | 'leftOutCall'> {
  toolCalls = toolCalls.map((call) => underDeclaredName(call, known));
  // Small models sometimes write the tool call as text instead of using the native field.
  let recovered = 0;
  let thoughtOf: ToolCall[] | undefined;
  // What the provider stopped is no finished step: as for a native call, none in its text runs, even a whole one.
  if (!toolCalls.length && known.size && !stopped) {
    const found = writtenCalls(content, known, { ended, mayReason: !thinking });
    if (found.calls.length) {
      toolCalls = found.calls;
      content = found.rest;
      recovered = found.calls.length;
    } else if (!thinking && content.includes(THINK_CLOSE)) thoughtOf = writtenCalls(content, known, { ended }).calls;
  }
  const left = ended || recovered || !known.size ? content : withoutCalls(content, known, { mayReason: !thinking });
  // After the calls were read, since the arguments of one can hold the tag.
  const split = thinking ? splitSecondReasoning(left) : { thinking: '', answer: left };
  const message: Message = { role: 'assistant', content: split.answer };
  if (thinking) message.thinking = split.thinking ? `${thinking.trimEnd()}\n\n${split.thinking}` : thinking;
  if (toolCalls.length) message.tool_calls = toolCalls;
  return { message, recovered, thoughtOf, leftOutCall: left === content ? undefined : true };
}

/**
 * Non-streaming helper for background jobs (titles, summaries, memory extraction). '' for a reply that the length limit
 * or the provider cut: half a summary or half a command would pass for a whole one. `paid` is told what the request
 * cost, also when it fails or is stopped.
 */
export async function complete(host: string, o: Omit<ChatOptions, 'tools'>, paid?: Paid): Promise<string> {
  const sent = !o.signal?.aborted;
  let out = '';
  try {
    for await (const ev of chatStream(host, { ...o, think: false })) {
      if (ev.type !== 'done') continue;
      paid?.(ev.stats.metrics, o.model);
      if (!wasCut(ev.stats.metrics.doneReason)) out = ev.message.content;
    }
  } catch (e) {
    paid?.(costOfFailed(e, o.model, sent && !!o.signal?.aborted), o.model);
    throw e;
  }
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
    const res = await ollamaClient(host).list();
    for (const m of res.models) noteOllamaModel(host, host, m.name, m);
    return res.models.map((m) => ({
      name: m.name,
      size: m.size,
      modified: new Date(m.modified_at),
      family: m.details?.family,
      params: m.details?.parameter_size,
      quant: m.details?.quantization_level,
    }));
  } catch (e) {
    throw mapOllamaError(e, host);
  }
}

/** How long Ollama may take to say what a model can do, in ms. A message with an image waits for the answer. */
const SHOW_LIMIT_MS = 5000;

/**
 * What `model` can do, as Ollama names it: 'completion', 'tools', 'vision'; nothing when Ollama can't say, or takes
 * too long to. A hosted model is assumed to do all three (the provider rejects what it can't). A model on llama-server
 * sees images only with a vision projector, which the server reports (LlamaServerBackend.hasVision); when it can't say
 * (not running yet), vision is assumed and the server's own error reaches the user.
 */
export async function modelCapabilities(host: string, model: string): Promise<string[]> {
  const remote = remoteModel(model);
  if (remote?.kind === 'llama-server') {
    const { backend } = backendFor(host, model);
    const vision = await (backend as LlamaServerBackend).hasVision(model);
    return ['completion', 'tools', ...(vision === false ? [] : ['vision'])];
  }
  if (remote) return ['completion', 'tools', 'vision'];
  try {
    const res = (await briefOllamaClient(host, SHOW_LIMIT_MS).show({ model })) as unknown as {
      capabilities?: string[];
    };
    noteOllamaModel(host, host, model, res);
    return res.capabilities ?? [];
  } catch {
    return [];
  }
}

/**
 * Whether `model` can see images, for a tool that would send one (a screenshot). It fails closed where
 * modelCapabilities assumes yes: a llama-server that can't say (LlamaServerBackend.hasVision undefined) counts as no,
 * and so does every hosted provider, whose answer quail can't check and which would get a picture of the user's
 * screen. Only a llama-server with a projector and an Ollama model that lists `vision` get screenshots, and only when
 * they run on this machine: not Ollama's cloud models, nor a server at another address (#545). What a hosted model may
 * see of some other tools' pictures is the owner's to say (src/agent/sharedpicture.ts).
 */
export async function modelSeesImages(host: string, model: string): Promise<boolean> {
  // In this order: asking whether it sees is also what tells where an Ollama model runs.
  return (await modelVision(host, model)) === true && runsHere(host, model);
}

/** Whether `model` can see images, or undefined when only trying can tell: a hosted model, or a server that can't say. */
export async function modelVision(host: string, model: string): Promise<boolean | undefined> {
  const sees = await askVision(host, model);
  if (sees === undefined) unsaid.add(visionKey(host, model));
  else unsaid.delete(visionKey(host, model));
  return sees;
}

async function askVision(host: string, model: string): Promise<boolean | undefined> {
  const { backend, id, remote } = backendFor(host, model);
  if (backend instanceof LlamaServerBackend) return backend.hasVision(id);
  if (remote) return undefined;
  const caps = await modelCapabilities(host, model);
  return caps.length ? caps.includes('vision') : undefined;
}

/** The models whose server had no answer the last time it was asked about images. */
const unsaid = new Set<string>();
const visionKey = (host: string, model: string) => `${host} ${model}`;

/** How long a message without an image gives the server to say whether the model sees images, in ms. */
const VISION_MOMENT_MS = 500;

/**
 * modelVision for a message that has no image of its own but follows some: what the server says at once, as a working
 * one does, else undefined. The question goes on, and once it has had no answer the next message doesn't wait at all.
 */
export function visionAtOnce(host: string, model: string): Promise<boolean | undefined> {
  const moment = unsaid.has(visionKey(host, model)) ? 0 : VISION_MOMENT_MS;
  const asked = modelVision(host, model);
  // Nobody hears it fail once the moment has passed.
  asked.catch(() => {});
  return within(moment, asked);
}

/** Ask Ollama to unload a model now (frees memory before loading a big one). The request ends after `limitMs`. */
export async function unload(host: string, model: string, limitMs?: number): Promise<void> {
  if (remoteModel(model)) return;
  const client = limitMs === undefined ? ollamaClient(host) : briefOllamaClient(host, limitMs);
  try {
    await client.generate({ model, prompt: '', keep_alive: 0 });
  } catch {}
}

/**
 * Load a model into memory without generating anything. Pass the num_ctx real requests will send
 * (`requestCtx(config, model)`, undefined for a pinned profile): Ollama reloads a model whose num_ctx changes, so a
 * warmup at any other value means a second load on the first turn.
 */
export async function warmup(host: string, model: string, keep: string, numCtx?: number): Promise<void> {
  if (remoteModel(model)) return;
  noteModelUse(host, model);
  try {
    await beforeModelUse(model);
    const options = numCtx !== undefined ? { options: { num_ctx: numCtx } } : {};
    const load = () => ollamaClient(host).generate({ model, prompt: '', keep_alive: keep, ...options });
    await whileUsing(model, load, 'loading');
  } catch {}
}

export async function loadedModels(host: string): Promise<string[]> {
  try {
    return (await ollamaClient(host).ps()).models.map((m) => m.name);
  } catch {
    return [];
  }
}

/**
 * The models Ollama has loaded, or undefined when it doesn't answer within `timeoutMs`. For a check that must never
 * hold up a step, unlike loadedModels, which waits as long as the client does.
 */
export async function loadedModelsWithin(host: string, timeoutMs: number): Promise<string[] | undefined> {
  const base = /^https?:\/\//.test(host) ? host : `http://${host}`;
  try {
    const res = await fetch(`${base.replace(/\/+$/, '')}/api/ps`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return undefined;
    const body = (await res.json()) as { models?: { name?: string }[] };
    return body.models?.flatMap((m) => (m.name ? [m.name] : []));
  } catch {
    return undefined;
  }
}

/** How long a turn waits for the GPU to be freed, in ms. */
const ROOM_LIMIT_MS = 10_000;

/**
 * Unload every loaded model except `keep`, so a big model has the GPU memory to itself. The wait for it ends after
 * ROOM_LIMIT_MS, as Ollama makes room itself when it must, and with `signal`. After a stop nothing more is unloaded: the
 * next message may use the model by then.
 */
export async function makeRoomFor(host: string, keep: string, signal?: AbortSignal): Promise<void> {
  if (!ollamaLoads(keep)) return; // it needs no memory here
  const freed = loadedModels(host).then((loaded) => {
    const others = signal?.aborted ? [] : loaded.filter((m) => m !== keep);
    return Promise.all(others.map((m) => unload(host, m)));
  });
  await untilStopped(signal, within(ROOM_LIMIT_MS, freed));
}

/**
 * A vector for each text, or undefined when the server gave none. `carries` is what of the owner's can be in the texts,
 * as in ChatOptions: it throws KeptBack when the model may not have it. `holdsMoney`, as there too: such a text isn't
 * sent to a hosted model.
 */
export async function embed(
  host: string,
  model: string,
  input: string[],
  carries: Carried | undefined,
  holdsMoney: boolean,
): Promise<number[][] | undefined> {
  if (holdsMoney && !(await runsOnThisMac(host, model))) return undefined;
  await checkDoor(host, { model, carries });
  const remote = remoteModel(model);
  noteModelUse(modelServer(host, remote), model);
  if (remote) return remoteEmbed(remote, input, holdsMoney);
  try {
    await beforeModelUse(model);
    const embedded = await whileUsing(model, () =>
      ollamaClientFor(host, { holdsMoney }).embed({ model, input, truncate: true }),
    );
    return embedded.embeddings;
  } catch {
    return undefined;
  }
}
