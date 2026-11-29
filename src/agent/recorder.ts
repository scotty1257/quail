import type { Message, Tool } from 'ollama';
import type { Think } from '../llm/backend';
import { backendFor, type Stats } from '../llm/client';
import { fromMetrics, record, type SessionPerf, type StepType, type TelemetryRecord } from '../telemetry';
import { calibrateTokens, estimateTokens, shortHash } from '../tokens';
import { CALL_TOOL } from '../tools/meta';
import { parseArgs, type ToolDef } from '../tools/registry';
import type { ToolOutcome } from './failures';
import { canonicalArguments } from './request';

/** A request as sent, to find where the next one stops extending it. */
export interface SentRequest {
  system: string;
  tools: string;
  messages: string[];
  model: string;
  promptTokens: number;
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
}

/**
 * Unwrap call_tool(name, arguments) into the call it stands for. A call_tool without a usable name unwraps to '',
 * which no tool has, so it takes the unknown-tool path.
 */
export function unwrapCall(name: string, args: unknown): { name: string; args: unknown } {
  if (name !== CALL_TOOL) return { name, args };
  const a = canonicalArguments(args);
  return { name: String(a.name ?? ''), args: a.arguments ?? {} };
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

/** Tool calls in a reply that name no callable tool or don't parse against its schema. */
function countParseFailures(assistant: Message, byName: Map<string, ToolDef>): number {
  let failures = 0;
  for (const call of assistant.tool_calls ?? []) {
    const u = unwrapCall(call.function.name, call.function.arguments);
    const t = byName.get(u.name);
    if (!t || t.name === CALL_TOOL || !parseArgs(t, u.args).ok) failures++;
  }
  return failures;
}

/** Characters the server read for a request, to teach the estimator this model's characters per token. */
function requestChars(msgs: Message[], toolsJson: string): number {
  return (
    toolsJson.length +
    msgs.reduce(
      (a, m) =>
        a + m.content.length + (m.thinking?.length ?? 0) + (m.tool_calls ? JSON.stringify(m.tool_calls).length : 0),
      0,
    )
  );
}

/**
 * One telemetry record per request: cache reuse, timings, parse failures, and where the prefix broke (if it did).
 * It keeps the previous request to compare against, and knows when history was rewritten on purpose (compaction,
 * rewind, a cancelled request), after which the next request may legitimately diverge.
 */
export class RequestRecorder {
  private last?: SentRequest;
  private rewritten = false;
  /** Chat-template hash per model, looked up once (in the background) the first time a model is used. */
  private templateHashes = new Map<string, string | undefined>();

  constructor(private readonly ctx: () => RecorderContext) {}

  /** History changed on purpose: the next request can't extend the last one, and that is not a prefix break. */
  markRewritten() {
    this.rewritten = true;
  }

  /**
   * How much of a request the server has not seen: everything after the previous request's messages, or all of it
   * after a rewrite or a model switch. `first` is true before any request was sent (the tools are new too).
   */
  unseen(messages: Message[]): { fresh: Message[]; first: boolean } {
    const prev = this.last;
    const extendable = prev && prev.model === this.ctx().model && !this.rewritten;
    return { fresh: extendable ? messages.slice(prev.messages.length + 1) : messages, first: !prev };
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
  ): SentRequest | undefined {
    const c = this.ctx();
    const system = JSON.stringify(msgs[0]);
    const toolsJson = JSON.stringify(tools);
    const ser = msgs.slice(1).map((m) => JSON.stringify(m));
    const prev = this.last;
    const comparable = prev && !this.rewritten && prev.model === c.model ? prev : undefined;
    const prefixBreak = comparable && findPrefixBreak(comparable, system, toolsJson, ser);
    const extended = comparable && prefixBreak === undefined ? comparable : undefined;
    const fullReprocess =
      !!extended &&
      !stats.metrics.reloaded &&
      extended.promptTokens > 1024 &&
      stats.metrics.cachedTokens < extended.promptTokens * 0.5;
    this.last = { system, tools: toolsJson, messages: ser, model: c.model, promptTokens: stats.metrics.promptTokens };
    this.rewritten = false;
    this.lookUpTemplateHash(c);
    const r = fromMetrics(stats.metrics, {
      session: c.id,
      turn: c.turns,
      step,
      stepType: c.ephemeral && c.nextStep !== 'report' ? 'subagent' : c.nextStep,
      model: c.model,
      mode: c.mode,
      templateHash: this.templateHashes.get(c.model),
      requestHash: shortHash(system + toolsJson + ser.join('\n')),
      ownPromptTokens: estimateTokens(system + toolsJson + ser.join(''), { model: c.model, headroom: 0 }),
      think: think ?? c.think,
      ...(watchdog ? { watchdog } : {}),
      parseFailures: countParseFailures(assistant, byName),
      recoveredCalls: stats.recoveredCalls,
      ...(prefixBreak !== undefined ? { prefixBreak } : {}),
      ...(fullReprocess ? { fullReprocess } : {}),
      ...(outcomes?.length ? { tools: outcomes } : {}),
    });
    c.perf.add(r);
    record(r);
    // Every real count teaches the estimator this model's characters per token.
    if (stats.metrics.promptTokens) calibrateTokens(c.model, requestChars(msgs, toolsJson), stats.metrics.promptTokens);
    return extended;
  }

  /** A request the watchdog cancelled: no server metrics, but it cost wall-clock time. */
  trip(step: number, think: Think | undefined, watchdog: NonNullable<TelemetryRecord['watchdog']>, wallMs: number) {
    const c = this.ctx();
    const { backend } = backendFor(c.host, c.model);
    const r: TelemetryRecord = {
      ...fromMetrics(
        {
          backend: backend.name,
          promptTokens: 0,
          cachedTokens: 0,
          cachedEstimated: false,
          evaluatedTokens: 0,
          prefillMs: 0,
          decodeTokens: 0,
          decodeMs: 0,
          reasoningTokens: 0,
          loadMs: 0,
          reloaded: false,
          wallMs,
          ttftMs: 0,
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
      watchdog,
    };
    this.rewritten = true; // the cancelled request never became part of the server's cache
    c.perf.add(r);
    record(r);
  }

  /** Start the template-hash lookup for a model the first time it is used; later records carry the hash. */
  private lookUpTemplateHash(c: RecorderContext) {
    const { backend, id } = backendFor(c.host, c.model);
    if (this.templateHashes.has(c.model) || !backend.templateHash) return;
    const model = c.model;
    this.templateHashes.set(model, undefined);
    void backend.templateHash(id).then((h) => this.templateHashes.set(model, h));
  }
}
