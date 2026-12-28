import type { Message, Tool } from 'ollama';
import { cacheUnknown, measuredPrefill, type SpentOn } from '../interaction/turnstats';
import { measuresCache, type RequestMetrics, type Think } from '../llm/backend';
import { backendFor, type Stats } from '../llm/client';
import { unsaidCost } from '../llm/providers';
import { detailChars, type SentReasoning } from '../llm/reasoningdetails';
import { calibrateTokens, estimateTokens } from '../llm/tokens';
import { resolveToolName } from '../llm/toolnames';
import { fromMetrics, record, recordSide, type SessionPerf, type StepType, type TelemetryRecord } from '../telemetry';
import { CALL_TOOL } from '../tools/meta';
import { parseArgs, type ToolDef } from '../tools/registry';
import { type RequestCost, sumCosts } from '../util/cost';
import { requestHash } from '../util/hash';
import type { ToolOutcome } from './failures';
import { unwrapCall } from './request';
import type { TurnSpending } from './spending';

/** A request as sent, to find where the next one stops extending it. */
export interface SentRequest {
  system: string;
  tools: string;
  messages: string[];
  model: string;
  promptTokens: number;
  /** The conversation's lineage when it was sent (see Conversation's View). */
  lineage: number;
}

/** The session facts a telemetry record names. Read again for every record: the model, turn and step change. */
export interface RecorderContext {
  id: string;
  turns: number;
  model: string;
  mode: string;
  host: string;
  ephemeral: boolean;
  nextStep: StepType;
  think: Think | undefined;
  perf: SessionPerf;
  spending: TurnSpending;
  /** The conversation's lineage: it changes when history was rewritten on purpose (cut, compaction, rewrite). */
  lineage: number;
}

/** Where a request stopped extending the previous one: 'tools', 'system', or the index of the first changed message. */
function findPrefixBreak(
  prev: SentRequest,
  system: string,
  tools: string,
  ser: string[],
): TelemetryRecord['prefixBreak'] {
  if (prev.tools !== tools) return 'tools';
  if (prev.system !== system) return 'system';
  for (let i = 0; i < prev.messages.length; i++) if (ser[i] !== prev.messages[i]) return i + 1; // counting the system message
  return undefined;
}

/** Tool calls in a reply that name no callable tool or don't parse, as JSON (`unread`) or against its schema. */
function countParseFailures(
  assistant: Message,
  byName: Map<string, ToolDef>,
  unread: Stats['unreadArguments'],
): number {
  let failures = 0;
  for (const [i, call] of (assistant.tool_calls ?? []).entries()) {
    const u = unwrapCall(call.function.name, call.function.arguments);
    const t = byName.get(resolveToolName(u.name, byName).name);
    if (!t || t.name === CALL_TOOL || unread?.[i] !== undefined || !parseArgs(t, u.args).ok) failures++;
  }
  return failures;
}

/** Characters the server read for a request, to teach the estimator this model's characters per token. */
function requestChars(msgs: Message[], toolsJson: string, own?: SentReasoning): number {
  return (
    toolsJson.length +
    detailChars([...(own?.values() ?? [])].flat()) +
    msgs.reduce(
      (a, m) =>
        a + m.content.length + (m.thinking?.length ?? 0) + (m.tool_calls ? JSON.stringify(m.tool_calls).length : 0),
      0,
    )
  );
}

/**
 * Nothing says what the server's cache held: it reported no figure, and no prefill time to infer one from, as a hosted
 * API does. Its zero is then no sign that the prompt was read again.
 */
const cacheUnseen = (m: RequestMetrics) => cacheUnknown([m]) && !measuredPrefill(m);

/** What a request's cost went to when no reply of the turn's own holds it; undefined for a reply the turn kept. */
function spentOn(step: StepType, answered: boolean): SpentOn | undefined {
  if (step === 'consult') return 'advice';
  if (step === 'compaction') return 'summaries';
  return answered ? undefined : 'dropped';
}

/**
 * One telemetry record per request: cache reuse, timings, parse failures, and where the prefix broke (if it did).
 * It keeps the previous request to compare against, and knows when history was rewritten on purpose (the
 * conversation's lineage changed: compaction, rewind, trimmed output) or a request was cancelled, after which the
 * next request may legitimately diverge.
 */
export class RequestRecorder {
  private last?: SentRequest;
  /**
   * The last request was cancelled and never became part of the server's cache, or stood apart from the conversation
   * (recordStandalone): either way the next request can't extend it.
   */
  private cancelled = false;
  /** Chat-template hash per model, looked up once (in the background) the first time a model is used. */
  private templateHashes = new Map<string, string | undefined>();

  constructor(private readonly ctx: () => RecorderContext) {}

  /** The previous request, when the next one on the current model and lineage could extend it. */
  private comparable(c: RecorderContext): SentRequest | undefined {
    const prev = this.last;
    return prev && !this.cancelled && prev.model === c.model && prev.lineage === c.lineage ? prev : undefined;
  }

  /**
   * How much of a request the server has not seen: everything after the previous request's messages, or all of it
   * after a rewrite or a model switch. `first` is true before any request was sent (the tools are new too).
   */
  unseen(messages: Message[]): { fresh: Message[]; first: boolean } {
    const prev = this.comparable(this.ctx());
    return { fresh: prev ? messages.slice(prev.messages.length + 1) : messages, first: !this.last };
  }

  /**
   * Record a finished request. Returns the previous request when this one extended it byte for byte on the same
   * model, i.e. when the server could have reused everything it had already read.
   */
  record(
    msgs: Message[],
    tools: Tool[],
    stats: Stats,
    assistant: Message,
    byName: Map<string, ToolDef>,
    step: number,
    think?: Think,
    watchdog?: TelemetryRecord['watchdog'],
    outcomes?: ToolOutcome[],
    reloadCause?: TelemetryRecord['reloadCause'],
    own?: SentReasoning,
  ): SentRequest | undefined {
    return this.recordFor(
      this.ctx(),
      msgs,
      tools,
      stats,
      assistant,
      byName,
      step,
      think,
      watchdog,
      outcomes,
      reloadCause,
      own,
    );
  }

  /** record() with the session facts given: a standalone request names the model it went to. */
  private recordFor(
    c: RecorderContext,
    msgs: Message[],
    tools: Tool[],
    stats: Stats,
    assistant: Message,
    byName: Map<string, ToolDef>,
    step: number,
    think?: Think,
    watchdog?: TelemetryRecord['watchdog'],
    outcomes?: ToolOutcome[],
    reloadCause?: TelemetryRecord['reloadCause'],
    own?: SentReasoning,
  ): SentRequest | undefined {
    const system = JSON.stringify(msgs[0]);
    const toolsJson = JSON.stringify(tools);
    // The reasoning that went back is part of what the server read. Only its hash and its size are recorded.
    const ser = msgs.slice(1).map((m, i) => JSON.stringify(own?.has(i + 1) ? { ...m, own: own.get(i + 1) } : m));
    const comparable = this.comparable(c);
    const prefixBreak = comparable && findPrefixBreak(comparable, system, toolsJson, ser);
    const extended = comparable && prefixBreak === undefined ? comparable : undefined;
    const fullReprocess =
      !!extended &&
      !stats.metrics.reloaded &&
      measuresCache(stats.metrics) &&
      extended.promptTokens > 1024 &&
      stats.metrics.cachedTokens < extended.promptTokens * 0.5 &&
      !cacheUnseen(stats.metrics);
    this.last = {
      system,
      tools: toolsJson,
      messages: ser,
      model: c.model,
      promptTokens: stats.metrics.promptTokens,
      lineage: c.lineage,
    };
    this.cancelled = false;
    this.lookUpTemplateHash(c);
    const r = fromMetrics(stats.metrics, {
      session: c.id,
      turn: c.turns,
      step,
      stepType: c.ephemeral && c.nextStep !== 'report' ? 'subagent' : c.nextStep,
      model: c.model,
      mode: c.mode,
      templateHash: this.templateHashes.get(c.model),
      requestHash: requestHash(system + toolsJson + ser.join('\n')),
      ownPromptTokens: estimateTokens(system + toolsJson + ser.join(''), { model: c.model, headroom: 0 }),
      think: think ?? c.think,
      ...(watchdog ? { watchdog } : {}),
      parseFailures: countParseFailures(assistant, byName, stats.unreadArguments),
      recoveredCalls: stats.recoveredCalls,
      ...(prefixBreak !== undefined ? { prefixBreak } : {}),
      ...(fullReprocess ? { fullReprocess } : {}),
      ...(outcomes?.length ? { tools: outcomes } : {}),
    });
    if (reloadCause && r.reloaded) r.reloadCause = reloadCause;
    this.keep(c, r, spentOn(c.nextStep, !watchdog));
    // Every real count teaches the estimator this model's characters per token.
    const { promptTokens, promptEstimated } = stats.metrics;
    if (promptTokens && !promptEstimated) calibrateTokens(c.model, requestChars(msgs, toolsJson, own), promptTokens);
    return extended;
  }

  /**
   * A finished request that is no part of the conversation (a digest of old tool output, a summary of dropped turns).
   * It is not compared with the request before it, and the next one is not compared with it: neither extends the
   * other, so a prefix break there would be noise. On a one-slot server it also evicts the conversation's cache, so
   * the next request is rightly counted as read in full. `think` is what was sent for it, undefined for nothing.
   */
  recordStandalone(msgs: Message[], stats: Stats, model: string, think: Think | undefined) {
    this.cancelled = true;
    // It may go to another model than the conversation's: a consult goes to the heavy one.
    this.recordFor(
      { ...this.ctx(), model, think },
      msgs,
      [],
      stats,
      { role: 'assistant', content: '' },
      new Map(),
      -1,
      think,
    );
    this.cancelled = true;
  }

  /** A request whose reply broke off and was dropped, but which its provider may charge for: recorded for its cost. */
  brokenOff(step: number, think: Think | undefined, cost: RequestCost, wallMs: number, model?: string) {
    if (cost.costUsd === undefined && !cost.costUnknown) return;
    this.recordUnanswered(model ? { ...this.ctx(), model } : this.ctx(), step, think, { ...cost, wallMs });
  }

  /** A request the watchdog cancelled: no server metrics, but it cost wall-clock time. */
  trip(
    step: number,
    think: Think | undefined,
    watchdog: NonNullable<TelemetryRecord['watchdog']>,
    wallMs: number,
    model?: string,
  ) {
    const c = model ? { ...this.ctx(), model } : this.ctx();
    this.cancelled = true; // the cancelled request never became part of the server's cache
    this.recordUnanswered(c, step, think, { ...unsaidCost(c.model), wallMs }, watchdog);
  }

  /** The record of a request that brought no reply to keep: nothing is known of it but its time and its cost. */
  private recordUnanswered(
    c: RecorderContext,
    step: number,
    think: Think | undefined,
    took: RequestCost & { wallMs: number },
    watchdog?: TelemetryRecord['watchdog'],
  ) {
    const { backend } = backendFor(c.host, c.model);
    const r: TelemetryRecord = {
      ...fromMetrics(
        {
          backend: backend.name,
          promptTokens: 0,
          cachedTokens: 0,
          cachedEstimated: true,
          evaluatedTokens: 0,
          prefillMs: 0,
          decodeTokens: 0,
          decodeMs: 0,
          reasoningTokens: 0,
          loadMs: 0,
          reloaded: false,
          ttftMs: 0,
          ...took,
        },
        {
          session: c.id,
          turn: c.turns,
          step,
          stepType: c.nextStep,
          model: c.model,
          mode: c.mode,
          requestHash: '',
          ownPromptTokens: 0,
          think,
          parseFailures: 0,
          recoveredCalls: 0,
        },
      ),
      ...(watchdog ? { watchdog } : {}),
    };
    this.keep(c, r, spentOn(c.nextStep, false));
  }

  /**
   * Counts a request beside the conversation's replies (the search decision, a picture, a memory's save): in the turn,
   * in /perf and in its model's cost in `quail stats`. One that cost nothing leaves no trace.
   */
  paidFor(on: SpentOn, cost: RequestCost, model: string) {
    const { costUsd, costUnknown } = sumCosts([cost]);
    if (costUsd === undefined && !costUnknown) return;
    const c = this.ctx();
    c.perf.addCost(cost);
    c.spending.add(on, cost);
    const { backend } = backendFor(c.host, model);
    recordSide({ session: c.id, turn: c.turns, side: on, backend: backend.name, model, costUsd, costUnknown });
  }

  /** The one way a record is kept, so that /perf and the turn count the same requests. */
  private keep(c: RecorderContext, r: TelemetryRecord, on: SpentOn | undefined) {
    c.perf.add(r);
    if (on) c.spending.add(on, r);
    record(r);
  }

  /** Start the template-hash lookup for a model the first time it is used; later records carry the hash. */
  private lookUpTemplateHash(c: RecorderContext) {
    const { backend, id } = backendFor(c.host, c.model);
    if (this.templateHashes.has(c.model) || !backend.templateHash) return;
    const model = c.model;
    this.templateHashes.set(model, undefined);
    // A failed lookup only leaves the hash off the records; it must never surface as an unhandled rejection.
    void backend
      .templateHash(id)
      .then((h) => this.templateHashes.set(model, h))
      .catch(() => undefined);
  }
}
