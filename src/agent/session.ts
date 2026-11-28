import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { Message, Tool } from 'ollama';
import { shortModel } from '../agents';
import { apiIndex, missingMemberHints } from '../apidocs';
import { isHarnessMessage, stripContext } from '../attachments';
import type { Checkpoints } from '../checkpoints';
import { autoVerify, condenseOutput } from '../checks';
import { type Config, keepAlive, type Mode, numCtx, reasoningReplay, requestCtx, routeModel } from '../config';
import { BackendError, type Think } from '../llm/backend';
import { calibration } from '../llm/calibration';
import { backendFor, chatStream, listModels, makeRoomFor, type Stats } from '../llm/client';
import { remoteModel } from '../llm/providers';
import { formatDiagnostics, lspFor } from '../lsp';
import { canSandbox, sandboxRootProblem } from '../sandbox';
import {
  decide,
  loadSettings,
  type Rules,
  readBlocked,
  runCheck,
  runHooks,
  type Settings,
  saveRule,
  suggestRule,
} from '../settings';
import { saveSession } from '../store/db';
import { fromMetrics, record, SessionPerf, type StepType, setTelemetry, type TelemetryRecord } from '../telemetry';
import { calibrateTokens, estimateTokens, shortHash } from '../tokens';
import { resolvePath } from '../tools/fs';
import { CALL_TOOL, toolSurface } from '../tools/meta';
import { capOutput, scratchRoot } from '../tools/output';
import { todayString } from '../tools/personal';
import { exitPlanTool, renderPlan, stepsFromText } from '../tools/plan';
import {
  type PlanStep,
  parseArgs,
  type Risk,
  type ToolContext,
  type ToolDef,
  type ToolResult,
  toOllamaTool,
  truncate,
} from '../tools/registry';
import { runCommandTool, takeJobNotices } from '../tools/shell';
import {
  type CompactOutcome,
  compactionPrompt,
  mergePinned,
  PINNED_SCHEMA,
  type PinnedFacts,
  parsePinned,
  renderPinned,
} from './compaction';
import { RepeatedCalls } from './repeats';
import {
  buildRequest,
  canonicalArguments,
  canonicalMessage,
  type FrozenPrefix,
  freezeTools,
  normalizeText,
} from './request';
import { routeThinking, toggleBrokeCache } from './think';
import { Watchdog } from './watchdog';

export interface ApprovalRequest {
  tool: ToolDef;
  label: string;
  args: Record<string, unknown>;
  risk: Risk;
  preview?: string;
  /** Set when the call is dangerous and needs a human even in auto mode. */
  reason?: string;
  /** A permission rule the user can save for this project ("always allow …"). */
  rule?: string;
  /** Set when a subagent is asking. */
  agent?: string;
}
/** 'project' saves `rule` for this project; for exit_plan, 'always' means "approve and switch to auto mode". */
/** `edit`: run it, but with these arguments changed (the user edited the command before approving). */
export type ApprovalAnswer =
  | 'yes'
  | 'always'
  | 'project'
  | 'no'
  | { feedback: string }
  | { edit: Record<string, unknown> };

export type AgentEvent =
  | { type: 'thinking'; text: string }
  | { type: 'text'; text: string }
  | { type: 'assistant'; message: Message; stats: Stats }
  | { type: 'tool_start'; id: string; name: string; label: string }
  | { type: 'tool_end'; id: string; name: string; label: string; result: ToolResult; ms: number }
  | { type: 'compacting' }
  | { type: 'compacted'; before: number }
  | { type: 'escalated'; from: string; to: string; reason: string }
  | { type: 'checkpoint' }
  | { type: 'tool_progress'; id: string; text: string }
  | { type: 'plan'; steps: PlanStep[] }
  | { type: 'mode'; planMode: boolean; auto: boolean }
  /** `discard`: the step is being redone, so text streamed for it so far is not part of the answer. */
  | { type: 'notice'; text: string; discard?: boolean }
  /** A model request is about to start: its estimated size, and how much of it the server hasn't seen yet. */
  | { type: 'request'; promptTokens: number; newTokens: number };

export interface SessionInit {
  config: Config;
  mode: Mode;
  cwd: string;
  model: string;
  tools: ToolDef[];
  systemPrompt: (s: Session) => string;
  /** Runs before each turn; may yield UI events and return extra context for the user message. */
  beforeTurn?: (s: Session, input: string, signal: AbortSignal) => AsyncGenerator<AgentEvent, string | undefined>;
  id?: string;
  messages?: Message[];
  title?: string | null;
  /** Build a subagent session (provided by modes, which knows the tools and prompts). */
  makeAgent?: (parent: Session, agent: string) => Session | undefined;
  /** Subagents: don't persist, don't run turn-level hooks or verify. */
  ephemeral?: boolean;
  /** Extra permission rules from the command line. */
  rules?: Partial<Rules>;
}

const WRITE_TOOLS = new Set(['edit_file', 'write_file']);
/** A request as sent, to find where the next one stops extending it. */
interface SentRequest {
  system: string;
  tools: string;
  messages: string[];
  model: string;
  promptTokens: number;
}
/** Whether a tool call runs, asks the human first (and why), or is refused by a deny rule. */
export type Approval = { ask: boolean; reason?: string; deny?: string };

/**
 * The approval decision for one tool call, pulled out of Session so a test can call it. The order matters: a deny rule
 * wins over everything; then a tool's alwaysAsk (protected writes, secret reads) asks even under an allow rule and in
 * auto mode; then ask and allow rules; then the tool's risk with auto mode and "always allow" answers.
 */
export function approvalFor(
  t: ToolDef,
  args: Record<string, unknown>,
  risk: Risk,
  s: { rules: Rules; cwd: string; ctx: ToolContext; auto: boolean; allowed: Set<string>; autoApproveNetwork?: boolean },
): Approval {
  const rule = decide(s.rules, t.name, args, s.cwd);
  if (rule === 'deny') return { ask: false, deny: 'a deny rule in your permissions' };
  const reason = t.alwaysAsk?.(args as never, s.ctx);
  if (reason) return { ask: true, reason };
  if (rule === 'ask') return { ask: true, reason: 'an "ask" rule in your permissions' };
  if (risk === 'safe' || rule === 'allow') return { ask: false };
  if (risk === 'network') return { ask: !s.autoApproveNetwork && !s.allowed.has(t.name) };
  const autoRun = s.auto || s.allowed.has(t.name);
  // An unasked command runs in the sandbox, which can't protect anything when the project is the home folder.
  const rootProblem = autoRun && risk === 'exec' && s.ctx.config.sandbox && canSandbox && sandboxRootProblem(s.cwd);
  if (rootProblem) return { ask: true, reason: rootProblem };
  return { ask: !autoRun };
}

/** Models whose template re-renders history when thinking is toggled: the router leaves them alone. */
const toggleUnsafe = new Set<string>();

export class Session {
  id: string;
  config: Config;
  mode: Mode;
  cwd: string;
  model: string;
  think: boolean;
  auto: boolean;
  tools: ToolDef[];
  messages: Message[];
  summary = '';
  title: string | null;
  lastPromptTokens = 0;
  /** Tools the user said "always" to this session. */
  allowed = new Set<string>();
  /** Web grounding for ask/chat. */
  grounding: Config['grounding'];
  /** Escalate to the heavy model when the turn keeps failing. */
  escalateAfter: number;
  checkpoints?: Checkpoints;
  /** Plan mode: read-only investigation that ends with a plan for the user to approve. */
  planMode = false;
  /** The current task plan (plan tool / approved plan), re-shown to the model every step. */
  plan: PlanStep[] = [];
  /** Permission rules, hooks and checks for this project. */
  settings: Settings;
  ephemeral: boolean;
  /** Git branch and the last status the model was shown (code mode sends it again when it changes). */
  gitBranch = '';
  lastGitStatus?: string;
  /** Set when running in a quail worktree. */
  worktree?: { path: string; branch: string };
  /** Per-turn scratch space for prompt builders (e.g. relevant memories). */
  turn: Record<string, unknown> = {};
  /** Cache reuse, prefill and decode totals for this session (/perf, status line). */
  perf = new SessionPerf();
  /** User turns run in this session. */
  turns = 0;
  /** What the next request is for (see StepType). */
  nextStep: StepType = 'user';
  /** The previous request, to find where a new one stops extending it. */
  private lastRequest?: SentRequest;
  /** History was rewritten on purpose (compaction, rewind): the next request may legitimately diverge. */
  private historyRewritten = false;
  private templateHashes = new Map<string, string | undefined>();
  private lastReminder = '';
  private lastReminderAt = 0;
  /** Auto-detected check commands the user allowed (true) or declined (false) this session. */
  private autoCheckOk = new Map<string, boolean>();
  private buildSystem: (s: Session) => string;
  private beforeTurn?: SessionInit['beforeTurn'];
  private makeAgent?: SessionInit['makeAgent'];
  /** The --allow and --deny rules this run was started with (kept when /resume switches sessions). */
  readonly cliRules?: Partial<Rules>;

  constructor(o: SessionInit) {
    this.id = o.id ?? randomUUID();
    this.config = o.config;
    this.mode = o.mode;
    this.cwd = o.cwd;
    this.model = routeModel(o.config, o.model);
    this.think = o.config.think[o.mode];
    this.auto = o.mode === 'code' && o.config.autoApprove;
    this.tools = o.tools;
    this.messages = o.messages ?? [];
    this.title = o.title ?? null;
    this.buildSystem = o.systemPrompt;
    this.beforeTurn = o.beforeTurn;
    this.makeAgent = o.makeAgent;
    this.ephemeral = !!o.ephemeral;
    this.cliRules = o.rules;
    this.settings = loadSettings(o.config, o.cwd, o.rules);
    this.grounding = o.mode === 'code' ? 'off' : o.config.grounding;
    this.escalateAfter = o.config.escalateAfter;
    setTelemetry(o.config.telemetry !== false);
    // Sessions saved before summaries moved into history kept them as a leading system message.
    const first = this.messages[0];
    if (first?.role === 'system' && first.content.startsWith('[summary]')) {
      this.summary = first.content.slice(9).trim();
      this.messages.shift();
      const u = this.messages.findIndex((m) => m.role === 'user');
      if (u >= 0)
        this.messages[u] = { ...this.messages[u], content: withSummary(this.summary, this.messages[u].content) };
    }
  }

  /**
   * The system prompt and tool schemas, frozen at the session's first request so every later request starts with
   * the same bytes. Plan mode and permissions restrict tools by refusing calls, never by changing this list.
   */
  private prefix?: FrozenPrefix;
  private prefixDate = '';

  /** A subagent may only run these (by name); everything else is refused. Undefined = no restriction. */
  allowedTools?: Set<string>;
  /** A subagent's role and rules, sent ahead of its task in the first user message. */
  brief?: string;

  /** Start from another session's frozen prefix (a subagent sharing its parent's cached system prompt and tools). */
  inheritPrefix(from: Session) {
    this.prefix = from.frozenPrefix;
    this.surface = from.surface;
    this.prefixDate = from.prefixDate;
  }

  /** Tools the model can reach: the declared core set (incl. tool_search/call_tool) and the long tail. */
  private surface?: { core: ToolDef[]; extras: ToolDef[] };

  get frozenPrefix(): FrozenPrefix {
    if (!this.prefix) {
      const built = this.buildPrefix();
      this.surface = built.surface;
      this.prefix = built.prefix;
      this.prefixDate = todayString();
    }
    return this.prefix;
  }

  /** The system prompt and tool schemas as they would be frozen now. Building has no side effects here. */
  private buildPrefix(): { prefix: FrozenPrefix; surface: { core: ToolDef[]; extras: ToolDef[] } } {
    const surface = toolSurface(this.tools, this.config.tools?.surface ?? 'core');
    let system = this.buildSystem(this);
    if (surface.extras.length)
      system += `\n\n## More tools\nThese run through call_tool (tool_search shows their parameters):\n${surface.extras.map((t) => `- ${t.name}: ${t.description.split(/(?<=\.)\s/)[0]}`).join('\n')}`;
    return { prefix: { system, tools: freezeTools(surface.core.map(toOllamaTool)) }, surface };
  }

  /**
   * What /context measures. Before the first turn the prefix is only estimated, not frozen: freezing it here
   * would fix the system prompt before code mode's beforeTurn has waited for the tree-sitter repo map, so every
   * request would carry the regex fallback (and a cache prefix built from it). See docs/performance.md.
   */
  contextSnapshot() {
    const prefix = this.prefix ?? this.buildPrefix().prefix;
    return {
      system: prefix.system,
      tools: prefix.tools,
      messages: this.messages,
      model: this.model,
      budget: this.contextBudget,
      lastPromptTokens: this.lastPromptTokens,
    };
  }

  /** Every tool callable by name this session: the declared ones, the meta tools and the long tail. */
  private callable(): Map<string, ToolDef> {
    void this.frozenPrefix;
    return new Map([...this.tools, ...(this.surface?.core ?? [])].map((t) => [t.name, t]));
  }

  /** Unwrap call_tool(name, arguments) into the call it stands for. */
  private static unwrap(name: string, args: unknown): { name: string; args: unknown } {
    if (name !== CALL_TOOL) return { name, args };
    const a = canonicalArguments(args);
    return { name: String(a.name ?? ''), args: a.arguments ?? {} };
  }

  /** Rebuild the frozen prefix at the next request (new conversation, or tools changed before it started). */
  resetPrefix() {
    this.prefix = undefined;
    this.surface = undefined;
  }

  get numCtx() {
    return numCtx(this.config, this.model);
  }

  /** Share of the usable context the last request filled (0–1). */
  get contextUsage() {
    return this.lastPromptTokens / this.contextBudget;
  }

  system(): Message {
    return { role: 'system', content: this.frozenPrefix.system };
  }

  reloadSettings() {
    this.settings = loadSettings(this.config, this.cwd, this.cliRules);
  }

  save() {
    if (!this.messages.length || this.ephemeral) return;
    if (!this.title) {
      // What you typed, without the context quail added to it.
      const firstUser = stripContext(
        this.messages.find((m) => m.role === 'user' && !isHarnessMessage(m.content))?.content ?? '',
      );
      this.title = firstUser.replace(/\s+/g, ' ').trim().slice(0, 70) || null;
    }
    try {
      saveSession({ id: this.id, mode: this.mode, model: this.model, title: this.title, cwd: this.cwd }, this.messages);
    } catch {
      // Persistence is best-effort; never break the conversation over it.
    }
  }

  clear() {
    this.lastReminder = '';
    this.messages = [];
    this.historyRewritten = true;
    this.perf = new SessionPerf();
    this.turns = 0;
    this.summary = '';
    this.pinned = { task: '', constraints: [], decisions: [], files: [], progress: '' };
    this.sinceCompaction = Number.POSITIVE_INFINITY;
    this.lastPromptTokens = 0;
    this.prefix = undefined;
    this.surface = undefined;
    this.id = randomUUID();
    this.title = null;
  }

  /** Facts that survive every compaction verbatim: the task, constraints, decisions and files touched. */
  pinned: PinnedFacts = { task: '', constraints: [], decisions: [], files: [], progress: '' };
  /** Requests since the last compaction (hysteresis: it never fires again right away). */
  private sinceCompaction = Number.POSITIVE_INFINITY;

  /**
   * Tokens of context the model can actually use: the measured effective context (`quail bench context`) or
   * num_ctx, whichever is smaller, minus room for the reply.
   */
  get contextBudget(): number {
    const ctx = this.numCtx;
    const measured = calibration(this.model).contextBudget?.tokens;
    const room = Math.min(this.config.watchdog?.maxTokens || 8192, Math.floor(ctx * 0.25));
    return Math.max(1024, Math.min(measured ?? ctx, ctx) - room);
  }

  /**
   * Hysteresis: summarize past the trigger, but never twice within the cooldown. Nearly full within the cooldown,
   * only drop older tool output (no model call).
   */
  shouldCompact(): 'summarize' | 'trim' | false {
    const c = this.config.compaction ?? { trigger: 0.78, target: 0.35, cooldownSteps: 4 };
    const u = this.contextUsage;
    if (u <= c.trigger) return false;
    if (this.sinceCompaction >= c.cooldownSteps) return 'summarize';
    return u > 0.95 ? 'trim' : false;
  }

  /** Replace tool output older than the last `keep` results with a one-line note. Returns tokens freed. */
  trimToolOutput(keep = 1): number {
    const toolAt = this.messages.flatMap((m, i) => (m.role === 'tool' ? [i] : []));
    const keepSet = new Set(toolAt.slice(-keep));
    let freed = 0;
    this.messages = this.messages.map((m, i) => {
      if (m.role !== 'tool' || keepSet.has(i) || m.content.startsWith('[output removed')) return m;
      const t = estimateTokens(m.content, { model: this.model });
      if (t < 200) return m;
      freed += t;
      return {
        ...m,
        content: `[output removed to free context (${m.content.split('\n').length} lines) — call ${m.tool_name ?? 'the tool'} again if you still need it]`,
      };
    });
    if (freed) {
      this.historyRewritten = true;
      this.lastPromptTokens = Math.max(0, this.lastPromptTokens - freed);
    }
    return freed;
  }

  /**
   * Compact the conversation down to about `compaction.target` of the budget. The summary is requested as a
   * continuation of the current conversation on the same model — its whole prefix is a cache hit, only the
   * summary itself is decoded — as structured facts that are pinned and carried forward verbatim. The latest
   * turns stay as they are; older tool output in them is dropped. A summary that stalls or is cut off leaves the
   * history untouched and reports 'unfinished', so a manual /compact can say so rather than "nothing to compact".
   */
  async compact(signal?: AbortSignal): Promise<CompactOutcome> {
    const c = this.config.compaction ?? { trigger: 0.78, target: 0.35, cooldownSteps: 4 };
    const userIdx = this.messages.map((m, i) => (m.role === 'user' ? i : -1)).filter((i) => i >= 0);
    if (userIdx.length < 1 || this.messages.length < 3) return 'nothing';
    // The cooldown starts with the attempt: a failed summary must not be retried on every step.
    this.sinceCompaction = 0;
    const reasoning = reasoningReplay(this.config, this.model);
    const tokensOf = (m: Message) =>
      estimateTokens(
        m.content +
          (reasoning === 'preserve' && m.thinking ? m.thinking : '') +
          (m.tool_calls ? JSON.stringify(m.tool_calls) : ''),
        { model: this.model },
      );
    // Keep whole turns from the end while they fit in the target (minus room for the summary).
    const allowance = Math.max(
      512,
      Math.floor(this.contextBudget * c.target) -
        estimateTokens(this.frozenPrefix.system, { model: this.model }) -
        1500,
    );
    let cut = userIdx[userIdx.length - 1];
    let kept = this.messages.slice(cut).reduce((a, m) => a + tokensOf(m), 0);
    for (let k = userIdx.length - 2; k >= 0; k--) {
      const more = this.messages.slice(userIdx[k], cut).reduce((a, m) => a + tokensOf(m), 0);
      if (kept + more > allowance) break;
      kept += more;
      cut = userIdx[k];
    }

    const raw = await this.askStructured(compactionPrompt(this.pinned), {
      step: 'compaction',
      format: PINNED_SCHEMA,
      maxTokens: 2048,
      signal,
    });
    // The server stalled or cut the reply off; the cooldown above keeps it from retrying every step.
    if (raw === undefined) return 'unfinished';
    const facts = parsePinned(raw);
    if (!facts && !raw.trim()) return 'unfinished';
    this.pinned = mergePinned(
      this.pinned,
      facts ?? { task: '', constraints: [], decisions: [], files: [], progress: raw.trim().slice(0, 2000) },
    );
    const summary = renderPinned(this.pinned);
    this.summary = summary;

    const tail = this.messages.slice(cut);
    // Older tool output in the kept turns goes too; the last few results stay.
    const toolAt = tail.flatMap((m, i) => (m.role === 'tool' ? [i] : []));
    const keepTools = new Set(toolAt.slice(-3));
    const trimmed = tail.map((m, i) =>
      m.role === 'tool' && !keepTools.has(i) && tokensOf(m) > 300
        ? {
            ...m,
            content: `[output removed during compaction (${m.content.split('\n').length} lines) — call ${m.tool_name ?? 'the tool'} again if you still need it]`,
          }
        : m,
    );
    trimmed[0] = { ...trimmed[0], content: withSummary(summary, trimmed[0].content.replace(SUMMARY_RE, '')) };
    this.messages = trimmed;
    // Still over the target (one huge turn)? Keep only the newest tool result in full.
    if (trimmed.reduce((a, m) => a + tokensOf(m), 0) > allowance) this.trimToolOutput(1);
    this.historyRewritten = true;
    this.lastReminder = '';
    this.sinceCompaction = 0;
    const systemTokens = estimateTokens(this.frozenPrefix.system + JSON.stringify(this.frozenPrefix.tools), {
      model: this.model,
    });
    this.lastPromptTokens = systemTokens + trimmed.reduce((a, m) => a + tokensOf(m), 0);
    return 'compacted';
  }

  /** Drop history after `count` messages (rewind). The next request legitimately diverges from the last one. */
  truncate(count: number) {
    this.messages = this.messages.slice(0, count);
    this.historyRewritten = true;
  }

  /**
   * One telemetry record per request: cache reuse, timings, parse failures, and where the prefix broke (if it did).
   * Returns the previous request when this one extended it byte for byte on the same model, i.e. when the server
   * could have reused everything it had already read.
   */
  private recordRequest(
    msgs: Message[],
    tools: Tool[],
    stats: Stats,
    assistant: Message,
    byName: Map<string, ToolDef>,
    step: number,
    think?: Think,
    watchdog?: TelemetryRecord['watchdog'],
  ): SentRequest | undefined {
    const system = JSON.stringify(msgs[0]);
    const toolsJson = JSON.stringify(tools);
    const ser = msgs.slice(1).map((m) => JSON.stringify(m));
    let prefixBreak: TelemetryRecord['prefixBreak'];
    const prev = this.lastRequest;
    if (prev && !this.historyRewritten && prev.model === this.model) {
      if (prev.tools !== toolsJson) prefixBreak = 'tools';
      else if (prev.system !== system) prefixBreak = 'system';
      else
        for (let i = 0; i < prev.messages.length; i++)
          if (ser[i] !== prev.messages[i]) {
            prefixBreak = i + 1; // index in the request, counting the system message
            break;
          }
    }
    const extended = prev && !this.historyRewritten && prev.model === this.model && prefixBreak === undefined;
    const fullReprocess =
      !!extended &&
      !stats.metrics.reloaded &&
      prev.promptTokens > 1024 &&
      stats.metrics.cachedTokens < prev.promptTokens * 0.5;
    this.lastRequest = {
      system,
      tools: toolsJson,
      messages: ser,
      model: this.model,
      promptTokens: stats.metrics.promptTokens,
    };
    this.historyRewritten = false;
    let parseFailures = 0;
    for (const c of assistant.tool_calls ?? []) {
      const u = Session.unwrap(c.function.name, c.function.arguments);
      const t = byName.get(u.name);
      if (!t || t.name === CALL_TOOL || !parseArgs(t, u.args).ok) parseFailures++;
    }
    const { backend } = backendFor(this.config.host, this.model);
    if (!this.templateHashes.has(this.model) && backend.templateHash) {
      const model = this.model;
      this.templateHashes.set(model, undefined);
      void backend.templateHash(backendFor(this.config.host, model).id).then((h) => this.templateHashes.set(model, h));
    }
    const r = fromMetrics(stats.metrics, {
      session: this.id,
      turn: this.turns,
      step,
      stepType: this.ephemeral && this.nextStep !== 'report' ? 'subagent' : this.nextStep,
      model: this.model,
      mode: this.mode,
      templateHash: this.templateHashes.get(this.model),
      requestHash: shortHash(system + toolsJson + ser.join('\n')),
      ownPromptTokens: estimateTokens(system + toolsJson + ser.join(''), { model: this.model, headroom: 0 }),
      think: think ?? this.think,
      ...(watchdog ? { watchdog } : {}),
      parseFailures,
      recoveredCalls: stats.recoveredCalls,
      ...(prefixBreak !== undefined ? { prefixBreak } : {}),
      ...(fullReprocess ? { fullReprocess } : {}),
    });
    this.perf.add(r);
    record(r);
    // Every real count teaches the estimator this model's characters per token.
    if (stats.metrics.promptTokens) {
      const chars =
        toolsJson.length +
        msgs.reduce(
          (a, m) =>
            a + m.content.length + (m.thinking?.length ?? 0) + (m.tool_calls ? JSON.stringify(m.tool_calls).length : 0),
          0,
        );
      calibrateTokens(this.model, chars, stats.metrics.promptTokens);
    }
    return extended ? prev : undefined;
  }

  /** A request the watchdog cancelled: no server metrics, but it cost wall-clock time. */
  private recordTrip(
    step: number,
    think: Think | undefined,
    watchdog: NonNullable<TelemetryRecord['watchdog']>,
    wallMs: number,
  ) {
    const { backend } = backendFor(this.config.host, this.model);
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
          session: this.id,
          turn: this.turns,
          step,
          stepType: this.nextStep,
          model: this.model,
          mode: this.mode,
          requestHash: '',
          ownPromptTokens: 0,
          think,
          parseFailures: 0,
          recoveredCalls: 0,
        },
      ),
      watchdog,
    };
    this.historyRewritten = true; // the cancelled request never became part of the server's cache
    this.perf.add(r);
    record(r);
  }

  private needsApproval(t: ToolDef, args: Record<string, unknown>, risk: Risk): Approval {
    return approvalFor(t, args, risk, {
      rules: this.settings.rules,
      cwd: this.cwd,
      ctx: this.ctx(new AbortController().signal),
      auto: this.auto,
      allowed: this.allowed,
      autoApproveNetwork: this.config.autoApproveNetwork,
    });
  }

  /** The context tools run with. `approved` is a path the user just approved this call to read (see readBlocked). */
  private ctx(signal: AbortSignal, approved?: string): ToolContext {
    return {
      cwd: this.cwd,
      config: this.config,
      signal,
      plan: this.plan,
      setPlan: (p) => (this.plan = p),
      readBlocked: (tool, abs) => readBlocked(this.settings.rules, tool, abs, this.cwd, approved),
      // Reminders may be appended to a stored tool result, hence startsWith.
      inContext: (tool, output) => {
        const text = normalizeText(output);
        return this.messages.some((m) => m.role === 'tool' && m.tool_name === tool && m.content.startsWith(text));
      },
    };
  }

  /** Tools the model may call right now (plan mode hides the ones that change things). */
  visibleTools(): ToolDef[] {
    if (this.planMode)
      return this.tools.filter(
        (t) =>
          t.name === 'exit_plan' ||
          t.name === 'run_command' ||
          t.name === 'task' ||
          (typeof t.risk === 'string' && (t.risk === 'safe' || t.risk === 'network') && t.name !== 'plan'),
      );
    return this.tools.filter((t) => t.name !== 'exit_plan');
  }

  /** Short reminders appended to the latest message (not stored): plan mode, the plan, finished jobs. */
  private reminder(): string {
    const parts: string[] = [];
    if (this.planMode)
      parts.push(
        "PLAN MODE (read-only): investigate with the read and search tools — don't change files or run commands that change anything. When you understand the task, call exit_plan with a short numbered plan. If the user only asked a question, just answer it.",
      );
    else if (this.plan.length && this.plan.some((p) => p.status !== 'done'))
      parts.push(`Your plan (update it with the plan tool as you go):\n${renderPlan(this.plan)}`);
    if (this.mode === 'code' || this.ephemeral) parts.push(...takeJobNotices());
    // The date in the frozen system prompt went stale (a session running past midnight).
    if (this.prefix && this.prefixDate && todayString() !== this.prefixDate)
      parts.push(`Today is now ${todayString()}.`);
    return parts.length ? `<reminder>\n${parts.join('\n\n')}\n</reminder>` : '';
  }

  /** Run a subagent to completion and return its report. */
  private async runAgent(
    name: string,
    task: string,
    signal: AbortSignal,
    progress: (t: string) => void,
    approve: (r: ApprovalRequest) => Promise<ApprovalAnswer>,
  ): Promise<ToolResult> {
    const child = this.makeAgent?.(this, name);
    if (!child) return { output: `Could not start the ${name} agent.`, isError: true };
    const started = Date.now();
    let calls = 0;
    let errors = 0;
    const who = child.model !== this.model ? `${name} (${shortModel(child.model)})` : name;
    progress(`${who} agent starting…`);
    const input = child.brief ? `${child.brief}\n\nTask: ${task}` : task;
    for await (const ev of child.run(input, { signal, approve: (r) => approve({ ...r, agent: name }) })) {
      if (ev.type === 'tool_start') progress(`${who} · ${ev.name} ${ev.label}`.slice(0, 160));
      if (ev.type === 'tool_end') {
        calls++;
        if (ev.result.isError) errors++;
      }
    }
    const last = [...child.messages]
      .reverse()
      .find((m) => m.role === 'assistant' && m.content.trim() && !m.content.includes('[Interrupted'))
      ?.content.trim();
    // Ask for the result in a fixed shape (a continuation of the child's conversation: its prefix is cached).
    const structured = last && !signal.aborted ? await child.report(signal).catch(() => undefined) : undefined;
    const report = structured ? renderReport(structured) : last;
    const secs = Math.round((Date.now() - started) / 1000);
    return {
      output: report
        ? `[${name} agent report]\n${truncate(report, 6000)}`
        : `The ${name} agent finished without a report (${calls} tool calls). Try a more specific task, or do it yourself.`,
      isError: !report,
      summary: `${child.model !== this.model ? `${shortModel(child.model)} · ` : ''}${calls} tool call${calls === 1 ? '' : 's'}${errors ? ` (${errors} failed)` : ''} · ${secs}s`,
      display: report ? report.split('\n').slice(0, 6).join('\n') : undefined,
    };
  }

  /** A subagent's result as {conclusion, evidence, files}, requested as one more (cached) turn of its conversation. */
  async report(signal?: AbortSignal): Promise<AgentReport | undefined> {
    const raw = await this.askStructured(
      '[report] Give your result to the main agent as JSON: conclusion (the direct answer or outcome), evidence (short facts that support it, with path:line where you can), files (paths that matter). Only what you found; no process.',
      { step: 'report', format: REPORT_SCHEMA, maxTokens: 1500, signal },
    );
    return raw === undefined ? undefined : parseReport(raw);
  }

  /**
   * One more turn of this conversation, answered as JSON in `format` (a compaction summary, a subagent's report):
   * the conversation is resent as it stands, so everything before the instruction is a cache hit. Undefined when
   * the request never finished: the watchdog cut it off, or the reply was cut off mid-stream.
   */
  private async askStructured(
    instruction: string,
    o: { step: StepType; format: object; maxTokens: number; signal?: AbortSignal },
  ): Promise<string | undefined> {
    const reasoning = reasoningReplay(this.config, this.model);
    const req = buildRequest({ prefix: this.frozenPrefix, history: this.messages, reasoning });
    req.messages.push({ role: 'user', content: instruction });
    const prevStep = this.nextStep;
    this.nextStep = o.step;
    const watch = new Watchdog(this.watchdogLimits.requestSec, o.signal);
    const started = Date.now();
    let raw: string | undefined;
    try {
      for await (const ev of chatStream(this.config.host, {
        model: this.model,
        messages: req.messages,
        tools: req.tools,
        think: false,
        format: o.format,
        temperature: 0.2,
        maxTokens: o.maxTokens,
        numCtx: requestCtx(this.config, this.model),
        keepAlive: keepAlive(this.config, this.model),
        replayThinking: reasoning === 'preserve',
        signal: watch.signal,
      })) {
        if (ev.type !== 'done') {
          watch.progress(ev.type === 'progress' ? '' : ev.text);
          continue;
        }
        raw = ev.message.content;
        const reply: Message = { role: 'assistant', content: '' };
        this.recordRequest(req.messages, req.tools ?? [], ev.stats, reply, new Map(), -1, false);
      }
    } catch (e) {
      // A reply cut off mid-stream is no answer: like a stall, the caller carries on without it.
      if (e instanceof BackendError && e.kind === 'truncated' && !o.signal?.aborted) return undefined;
      if (!watch.tripped || o.signal?.aborted) throw e;
      this.recordTrip(-1, false, watch.tripped, Date.now() - started);
    } finally {
      watch.stop();
      this.nextStep = prevStep;
    }
    return raw;
  }

  /** The stall limit and decode cap every model request runs under. */
  private get watchdogLimits(): Config['watchdog'] {
    return this.config.watchdog ?? { requestSec: 300, maxTokens: 8192 };
  }

  /** A request's estimated size, and how much of it the server has to read before the first token. */
  private requestEvent(req: { messages: Message[]; tools?: Tool[] }): AgentEvent {
    const prev = this.lastRequest;
    // New to the server: everything after what it saw last time.
    const fresh =
      !prev || prev.model !== this.model || this.historyRewritten
        ? req.messages
        : req.messages.slice(prev.messages.length + 1); // +1: the system message
    const est = (ms: unknown[]) => estimateTokens(JSON.stringify(ms), { model: this.model, headroom: 0 });
    return {
      type: 'request',
      promptTokens: est(req.messages) + est(req.tools ?? []),
      newTokens: est(fresh) + (prev ? 0 : est(req.tools ?? [])),
    };
  }

  /** Show a plan for approval; on yes, leave plan mode (and maybe enter auto) with the plan's steps. */
  private async *approvePlan(
    plan: string,
    approve: (r: ApprovalRequest) => Promise<ApprovalAnswer>,
  ): AsyncGenerator<AgentEvent, { outcome: 'approved' | 'rejected' | 'feedback'; feedback?: string }> {
    const tool = this.tools.find((t) => t.name === 'exit_plan') ?? exitPlanTool;
    const answer = await approve({ tool, label: 'plan', args: { plan }, risk: 'safe', preview: plan });
    if (answer === 'no') return { outcome: 'rejected' };
    if (typeof answer === 'object')
      return { outcome: 'feedback', feedback: 'feedback' in answer ? answer.feedback : '' };
    this.planMode = false;
    if (answer === 'always') this.auto = true;
    const steps = stepsFromText(plan);
    if (steps.length) {
      steps[0].status = 'in_progress';
      this.plan = steps;
      yield { type: 'plan', steps };
    }
    yield { type: 'mode', planMode: false, auto: this.auto };
    return { outcome: 'approved' };
  }

  /** Run one user turn: model → tools → model … until the model answers without tool calls. */
  async *run(
    input: string,
    opts: { signal: AbortSignal; approve: (r: ApprovalRequest) => Promise<ApprovalAnswer>; images?: string[] },
  ): AsyncGenerator<AgentEvent> {
    const repeats = new RepeatedCalls();
    let verifyRounds = 0;
    let stopBlocks = 0;
    // A finished plan belongs to the previous task.
    if (this.plan.length && this.plan.every((p) => p.status === 'done')) this.plan = [];
    let partial = '';
    const startModel = this.model;
    let strikes = 0;
    let escalated = false;
    this.turn = {};
    this.model = routeModel(this.config, this.model); // /model may have picked a name the profile routes
    this.turns++;
    this.nextStep = 'user';

    let extra: string | undefined;
    if (this.beforeTurn) {
      const gen = this.beforeTurn(this, input, opts.signal);
      for (;;) {
        const r = await gen.next();
        if (r.done) {
          extra = r.value;
          break;
        }
        yield r.value;
      }
    }

    if (!this.ephemeral && this.settings.hooks.some((h) => h.event === 'UserPromptSubmit')) {
      const h = await runHooks(this.settings.hooks, 'UserPromptSubmit', {
        cwd: this.cwd,
        sessionId: this.id,
        prompt: input,
        signal: opts.signal,
        sandbox: this.sandboxesProjectCommands(),
      });
      for (const w of h.warnings) yield { type: 'notice', text: w };
      if (h.block) {
        yield { type: 'notice', text: `A UserPromptSubmit hook blocked this message: ${h.block}` };
        return;
      }
      if (h.context.length)
        extra = [extra, `<hook_context>\n${h.context.join('\n')}\n</hook_context>`].filter(Boolean).join('\n\n');
    }

    const userMsg: Message = { role: 'user', content: extra ? `${extra}\n\n${input}` : input };
    if (opts.images?.length) userMsg.images = opts.images;
    this.messages.push(userMsg);
    // After beforeTurn: on the first turn this freezes the system prompt, which includes the tree-sitter repo map that
    // code mode's beforeTurn waits for.
    const byName = this.callable();

    /** A turn that keeps failing on a small model gets handed to the heavy one. */
    let stepFailed = false;
    let noThinkOnce = false;
    let watchdogRetried = false;
    let serverRestarted = false;
    let serverLost: Error | undefined;
    let cutOff = false;
    let cutOffRetried = false;
    /** The think flag of this turn's previous request; undefined once a subagent has displaced its cache. */
    let lastThink: Think | undefined;
    const strike = async function* (this: Session, reason: string): AsyncGenerator<AgentEvent> {
      stepFailed = true;
      strikes++;
      if (escalated || !this.escalateAfter || strikes < this.escalateAfter) return;
      const heavy = this.config.models.heavy;
      if (!heavy || this.model === heavy) return;
      const remote = remoteModel(heavy);
      const installed = remote
        ? !!remote.apiKey
        : await listModels(this.config.host).then(
            (ms) => ms.some((m) => m.name === heavy),
            () => false,
          );
      if (!installed) return;
      escalated = true;
      const from = this.model;
      await makeRoomFor(this.config.host, heavy); // free the GPU before loading the big model
      this.model = heavy;
      yield { type: 'escalated', from, to: heavy, reason };
    }.bind(this);

    try {
      for (let step = 0; step < this.config.maxSteps; step++) {
        const compaction = this.shouldCompact();
        if (compaction === 'summarize') {
          yield { type: 'compacting' };
          const before = this.contextUsage;
          if ((await this.compact(opts.signal)) === 'compacted') yield { type: 'compacted', before };
        } else if (compaction === 'trim' && this.trimToolOutput())
          yield { type: 'notice', text: 'Context nearly full — dropped older tool output' };
        this.sinceCompaction++;

        let assistant: Message | undefined;
        partial = '';
        // Plan mode narrows what may run, not what the model is shown: the tool list is part of the cached prefix.
        const visibleNames = new Set(this.visibleTools().map((t) => t.name));
        // Reminders are written into the history (once, when they change) rather than patched onto a copy of the
        // last message: every earlier byte of the request then stays identical turn to turn, so llama.cpp / vLLM /
        // Ollama can reuse their cached prefix instead of re-reading the whole conversation.
        const note = this.reminder();
        // An unchanged reminder is repeated only once it has drifted well back in the context.
        if (
          note &&
          (note !== this.lastReminder || this.messages.length - this.lastReminderAt > 6) &&
          this.messages.length
        ) {
          const last = this.messages[this.messages.length - 1];
          this.messages[this.messages.length - 1] = { ...last, content: `${last.content}\n\n${note}` };
          this.lastReminderAt = this.messages.length;
        }
        this.lastReminder = note;
        const reasoning = reasoningReplay(this.config, this.model);
        const req = buildRequest({ prefix: this.frozenPrefix, history: this.messages, reasoning });
        const stepThink = noThinkOnce
          ? false
          : routeThinking({
              enabled: this.think,
              step: this.nextStep,
              policy: this.config.thinking?.policy ?? 'router',
              toggleUnsafe: toggleUnsafe.has(this.model),
            });
        noThinkOnce = false;
        yield this.requestEvent(req);
        // Watchdog: a stall limit, a decode cap and a loop detector. A runaway request is cancelled and retried once
        // without thinking — on Ollama this is the only hard limit on reasoning.
        const limits = this.watchdogLimits;
        const watch = new Watchdog(limits.requestSec, opts.signal);
        const started = Date.now();
        try {
          for await (const ev of chatStream(this.config.host, {
            model: this.model,
            messages: req.messages,
            tools: req.tools,
            think: stepThink,
            numCtx: requestCtx(this.config, this.model),
            keepAlive: keepAlive(this.config, this.model),
            temperature: this.config.temperature[this.mode],
            maxTokens: limits.maxTokens > 0 ? limits.maxTokens : undefined,
            replayThinking: reasoning === 'preserve',
            extraToolNames: this.surface?.extras.map((t) => t.name),
            signal: watch.signal,
          })) {
            if (ev.type === 'done') {
              const m = ev.message;
              // Out of tokens while still thinking: nothing usable came back.
              if (ev.stats.metrics.doneReason === 'length' && !m.tool_calls?.length && !m.content.trim()) {
                watch.tripped = 'decode_cap';
                this.recordRequest(req.messages, req.tools ?? [], ev.stats, m, byName, step, stepThink, watch.tripped);
                break;
              }
              assistant = m;
              const extended = this.recordRequest(req.messages, req.tools ?? [], ev.stats, m, byName, step, stepThink);
              // Some templates render the conversation differently per think flag, so switching it per step re-reads
              // everything. Only a request that extended the previous one on the same model, whose cache the server
              // would otherwise have reused, can show that.
              if (
                extended &&
                lastThink !== undefined &&
                stepThink !== lastThink &&
                !ev.stats.metrics.reloaded &&
                toggleBrokeCache({
                  evaluated: ev.stats.metrics.evaluatedTokens,
                  promptTokens: ev.stats.metrics.promptTokens,
                  prevPromptTokens: extended.promptTokens,
                })
              ) {
                toggleUnsafe.add(this.model);
                yield {
                  type: 'notice',
                  text: `${this.model} re-reads the conversation when thinking is switched per step — keeping it fixed for this model`,
                };
              }
              lastThink = stepThink;
              // evalTokens includes thinking; it stays in the context only when reasoning is replayed.
              const { thinking } = m;
              const thinkTokens =
                thinking && reasoning === 'drop'
                  ? ev.stats.metrics.reasoningTokens || Math.round(thinking.length / 4)
                  : 0;
              this.lastPromptTokens = ev.stats.promptTokens + Math.max(0, ev.stats.evalTokens - thinkTokens);
              // Stored byte-exact, reasoning included; buildRequest decides what is sent back.
              this.messages.push(canonicalMessage(m, 'preserve'));
              yield { type: 'assistant', message: m, stats: ev.stats };
            } else if (ev.type === 'progress') watch.progress('');
            else {
              if (ev.type === 'text') partial += ev.text;
              watch.progress(ev.text);
              yield ev;
            }
          }
        } catch (e) {
          if (!watch.tripped || opts.signal.aborted) {
            // The local server stopped (crash, update, someone quit the app): start it again and redo this step once.
            const restartable =
              !opts.signal.aborted &&
              !serverRestarted &&
              e instanceof BackendError &&
              e.kind === 'unavailable' &&
              this.config.startOllama &&
              !remoteModel(this.model);
            // A reply cut off mid-stream is redone once; what streamed of it is discarded.
            if (e instanceof BackendError && e.kind === 'truncated' && !opts.signal.aborted && !cutOffRetried)
              cutOff = true;
            else if (!restartable) throw e;
            else serverLost = e;
          }
        } finally {
          watch.stop();
        }
        if (cutOff) {
          cutOff = false;
          cutOffRetried = true;
          partial = '';
          this.nextStep = 'retry';
          yield { type: 'notice', text: 'The reply was cut off — trying again', discard: true };
          continue;
        }
        if (serverLost) {
          const lost = serverLost;
          serverLost = undefined;
          serverRestarted = true;
          yield {
            type: 'notice',
            text: 'Lost the connection to Ollama — restarting it and trying again',
            discard: true,
          };
          const { startOllama } = await import('../ollamastart');
          if (!(await startOllama(this.config.host))) throw lost;
          partial = '';
          this.nextStep = 'retry';
          continue;
        }
        const { tripped } = watch;
        if (tripped) {
          if (tripped !== 'decode_cap') this.recordTrip(step, stepThink, tripped, Date.now() - started);
          partial = '';
          const what =
            tripped === 'timeout'
              ? `stalled for ${limits.requestSec}s`
              : tripped === 'loop'
                ? 'started repeating itself'
                : `hit the ${limits.maxTokens}-token limit while thinking`;
          if (watchdogRetried) {
            yield {
              type: 'notice',
              text: `The model ${what} again — stopped. Try rephrasing, /heavy, or raise watchdog limits in the config.`,
            };
            return;
          }
          watchdogRetried = true;
          noThinkOnce = true;
          this.nextStep = 'retry';
          yield { type: 'notice', text: `The model ${what} — retrying without thinking`, discard: true };
          continue;
        }
        partial = '';
        cutOffRetried = false; // the step finished: a cut-off at a later step gets its own retry

        const calls = assistant?.tool_calls ?? [];
        if (!calls.length) {
          // An empty reply is a failure mode of small models: retry once on the heavy model.
          if (!assistant?.content.trim() && !escalated) {
            this.messages.pop();
            strikes = Math.max(strikes, this.escalateAfter - 1);
            const before = this.model;
            for await (const ev of strike('gave an empty reply')) yield ev;
            if (this.model !== before) {
              this.nextStep = 'retry';
              continue;
            }
          }
          if (this.ephemeral || opts.signal.aborted) return;
          // Small models often write the plan as text instead of calling exit_plan: offer it for approval anyway.
          if (this.planMode && assistant && stepsFromText(assistant.content).length >= 2) {
            const r = yield* this.approvePlan(assistant.content, opts.approve);
            if (r.outcome === 'rejected') return;
            this.messages.push({
              role: 'user',
              content:
                r.outcome === 'feedback'
                  ? `[plan feedback] Change the plan: ${r.feedback}`
                  : `[plan approved${this.auto ? ', auto mode on' : ''}] Implement the plan now, step by step, marking progress with the plan tool. Verify the result when done.`,
            });
            this.nextStep = 'user';
            continue;
          }
          // Automatic check: a turn that changed files must pass `verify` before it can finish.
          let verify = this.mode === 'code' ? this.settings.checks.verify : '';
          let detected = false;
          if (!verify && this.mode === 'code' && this.turn.edited && !this.ephemeral) {
            verify = autoVerify(this.cwd, this.settings.checks.auto ?? 'build');
            detected = !!verify;
            if (detected && !(await this.allowAutoCheck(verify, opts.approve))) verify = '';
          }
          if (verify && this.turn.edited && verifyRounds < this.settings.checks.maxRounds) {
            this.turn.edited = false;
            const id = randomUUID();
            yield { type: 'tool_start', id, name: 'check', label: verify };
            const started = Date.now();
            const r = await runCheck(
              verify,
              this.cwd,
              opts.signal,
              300,
              detected ? this.config.sandbox && !this.autoCheckAsked.has(verify) : this.sandboxesProjectCommands(),
            );
            if (r.notice) yield { type: 'notice', text: r.notice };
            const lines = r.output ? r.output.split('\n').length : 0;
            yield {
              type: 'tool_end',
              id,
              name: 'check',
              label: verify,
              ms: Date.now() - started,
              result: {
                output: r.output,
                isError: !r.ok,
                summary: r.ok ? `passed · ${lines} lines` : `failed (exit ${r.code})`,
                display: r.ok ? undefined : r.output.split('\n').slice(-8).join('\n'),
              },
            };
            if (opts.signal.aborted) return;
            if (!r.ok) {
              verifyRounds++;
              const hints = this.apiHints(r.output);
              this.messages.push({
                role: 'user',
                content: `[automatic check] \`${verify}\` failed (exit ${r.code}). Fix the problems, then finish:\n\`\`\`\n${condenseOutput(r.output, 6000)}\n\`\`\`${hints ? `\n\n<api_reference>\n${hints}\n</api_reference>` : ''}`,
              });
              this.nextStep = 'check';
              continue;
            }
          }
          if (this.settings.hooks.some((h) => h.event === 'Stop') && stopBlocks < 3) {
            const h = await runHooks(this.settings.hooks, 'Stop', {
              cwd: this.cwd,
              sessionId: this.id,
              result: assistant?.content,
              signal: opts.signal,
              sandbox: this.sandboxesProjectCommands(),
            });
            for (const w of h.warnings) yield { type: 'notice', text: w };
            if (h.block) {
              stopBlocks++;
              yield { type: 'notice', text: `Stop hook: ${h.block.split('\n')[0]}` };
              this.messages.push({ role: 'user', content: `[Stop hook] Before finishing: ${h.block}` });
              this.nextStep = 'user';
              continue;
            }
          }
          return;
        }

        stepFailed = false;
        const ranTask = calls.some((c) => c.function.name === 'task');
        for (const call of calls) {
          const unwrapped = Session.unwrap(call.function.name, call.function.arguments);
          const name = unwrapped.name;
          const id = randomUUID();
          const tool = name === CALL_TOOL ? undefined : byName.get(name);
          // The result answers the call as the model made it (call_tool stays call_tool in history).
          const pushResult = (content: string) =>
            this.messages.push({ role: 'tool', content: normalizeText(content), tool_name: call.function.name });

          if (!tool) {
            pushResult(
              `Unknown tool "${name}". Available: ${[...byName.keys()].filter((n) => n !== CALL_TOOL).join(', ')}.`,
            );
            yield {
              type: 'tool_end',
              id,
              name,
              label: '',
              ms: 0,
              result: { output: 'unknown tool', isError: true, summary: 'unknown tool' },
            };
            yield* strike('called a tool that does not exist');
            continue;
          }
          const parsed = parseArgs(tool, unwrapped.args);
          if (!parsed.ok) {
            pushResult(parsed.error);
            yield {
              type: 'tool_end',
              id,
              name,
              label: '',
              ms: 0,
              result: { output: parsed.error, isError: true, summary: 'bad arguments' },
            };
            yield* strike('sent invalid tool arguments');
            continue;
          }
          let args = parsed.args;
          let label = tool.label?.(args as never) ?? '';
          let editedNote = '';
          if (this.allowedTools && !this.allowedTools.has(name)) {
            pushResult(`${name} isn't available to this agent. Use: ${[...this.allowedTools].join(', ')}.`);
            yield {
              type: 'tool_end',
              id,
              name,
              label,
              ms: 0,
              result: { output: 'not available to this agent', isError: true, summary: 'not available here' },
            };
            stepFailed = true;
            continue;
          }

          if (repeats.stuck(name, parsed.args)) {
            pushResult(
              'You already made this exact call several times. Use the earlier results, try something different, or answer the user.',
            );
            yield { type: 'notice', text: `Stopped a repeated ${name} call` };
            yield* strike('kept repeating the same call');
            continue;
          }

          const refuse = (output: string, summary: string) => {
            stepFailed = true;
            pushResult(output);
            return { type: 'tool_end' as const, id, name, label, ms: 0, result: { output, isError: true, summary } };
          };

          if (name === 'exit_plan') {
            if (!this.planMode) {
              const out = 'The plan is already approved — go ahead and do the work.';
              pushResult(out);
              yield { type: 'tool_end', id, name, label, ms: 0, result: { output: out, hidden: true } };
              continue;
            }
            const plan = String(args.plan ?? '');
            const r = yield* this.approvePlan(plan, opts.approve);
            if (r.outcome === 'rejected') {
              yield refuse('The user rejected the plan. Wait for their instructions.', 'plan rejected');
              return;
            }
            if (r.outcome === 'feedback') {
              yield refuse(
                `The user wants changes to the plan: ${r.feedback}\nKeep investigating if needed, then call exit_plan again with the revised plan.`,
                'changes requested',
              );
              continue;
            }
            const out = `The user approved the plan${this.auto ? ' and turned on auto mode' : ''}. Implement it now, step by step${this.plan.length ? ', marking progress with the plan tool' : ''}. Verify the result when done.`;
            pushResult(out);
            yield {
              type: 'tool_end',
              id,
              name,
              label: 'plan',
              ms: 0,
              result: { output: out, summary: 'approved', display: plan },
            };
            continue;
          }

          const risk = typeof tool.risk === 'function' ? tool.risk(args as never, this.ctx(opts.signal)) : tool.risk;
          if (this.planMode && (!visibleNames.has(name) || risk === 'write' || risk === 'exec')) {
            yield refuse(
              `Plan mode is read-only: ${name} ${label} was not run. Investigate with read-only tools, then call exit_plan with your plan.`,
              'plan mode: read-only',
            );
            continue;
          }
          const need = this.needsApproval(tool, args, risk);
          if (need.deny) {
            yield refuse(
              `Blocked: ${name} ${label} is not allowed by ${need.deny}. Don't retry it; find another way or ask the user.`,
              'blocked by permissions',
            );
            continue;
          }
          if (this.settings.hooks.some((h) => h.event === 'PreToolUse')) {
            const h = await runHooks(this.settings.hooks, 'PreToolUse', {
              cwd: this.cwd,
              sessionId: this.id,
              tool: name,
              args,
              signal: opts.signal,
              sandbox: this.sandboxesProjectCommands(),
            });
            for (const w of h.warnings) yield { type: 'notice', text: w };
            if (h.block) {
              yield refuse(`A hook blocked this ${name} call: ${h.block}`, 'blocked by hook');
              continue;
            }
          }
          if (need.ask) {
            const preview = await tool.preview?.(args as never, this.ctx(opts.signal)).catch(() => undefined);
            const rule = need.reason ? undefined : suggestRule(name, args, this.cwd);
            const answer = await opts.approve({ tool, label, args, risk, preview, reason: need.reason, rule });
            if (answer === 'always') this.allowed.add(tool.name);
            if (answer === 'project' && rule) {
              saveRule(this.settings.key, rule);
              this.settings.rules.allow.push(rule);
            }
            if (typeof answer === 'object' && 'edit' in answer) {
              // The user changed the call before approving it: run theirs, and tell the model what actually ran.
              const edited = parseArgs(tool, { ...args, ...answer.edit });
              if (edited.ok) {
                args = edited.args;
                label = tool.label?.(args as never) ?? label;
                editedNote = `[The user edited this call before running it: ${JSON.stringify(answer.edit)}]\n`;
              }
            } else if (answer === 'no' || typeof answer === 'object') {
              const fb = typeof answer === 'object' && 'feedback' in answer ? ` The user said: ${answer.feedback}` : '';
              stepFailed = true;
              pushResult(`The user declined this ${name} call.${fb} Do not retry it unchanged.`);
              yield {
                type: 'tool_end',
                id,
                name,
                label,
                ms: 0,
                result: { output: 'declined', isError: true, summary: 'declined' },
              };
              if (answer === 'no') return; // hand control back to the user
              continue;
            }
          }

          yield { type: 'tool_start', id, name, label };
          const started = Date.now();
          let result: ToolResult;
          // Commands that ran without a human looking at them are sandboxed.
          const sandbox = risk === 'exec' && !need.ask && this.config.sandbox;
          const queue: string[] = [];
          let wake: (() => void) | undefined;
          let settled: { r?: ToolResult | string; e?: unknown } | undefined;
          // The user approved this call after it asked: ask rules no longer hide what is inside its own path.
          const approvedPath =
            need.ask && (typeof args.path === 'string' || name === 'grep' || name === 'list_dir')
              ? resolvePath(this.cwd, typeof args.path === 'string' ? args.path : '.')
              : undefined;
          const ctx: ToolContext = {
            ...this.ctx(opts.signal, approvedPath),
            sandbox,
            progress: (t) => {
              queue.push(t);
              wake?.();
            },
            spawnAgent: (agent, task, signal, progress) => this.runAgent(agent, task, signal, progress, opts.approve),
          };
          tool.run(args as never, ctx).then(
            (r) => {
              settled = { r };
              wake?.();
            },
            (e) => {
              settled = { e };
              wake?.();
            },
          );
          while (!settled) {
            await new Promise<void>((res) => {
              wake = res;
              if (settled || queue.length) res();
            });
            wake = undefined;
            while (queue.length) yield { type: 'tool_progress', id, text: queue.shift()! };
          }
          const done = settled as { r?: ToolResult | string; e?: unknown };
          if ('e' in done) {
            if (opts.signal.aborted) throw done.e;
            const msg = (done.e as Error)?.message ?? String(done.e);
            result = { output: `Error: ${msg}`, isError: true, summary: msg.slice(0, 80) };
          } else result = typeof done.r === 'string' ? { output: done.r } : done.r!;
          repeats.ran(name, parsed.args, !result.isError && (risk === 'write' || risk === 'exec'));

          if (WRITE_TOOLS.has(name) && !result.isError) {
            this.turn.edited = true;
            const check = this.mode === 'code' ? this.settings.checks.afterEdit : '';
            if (check && !opts.signal.aborted) {
              const c = await runCheck(check, this.cwd, opts.signal, 120, this.sandboxesProjectCommands());
              if (c.notice) yield { type: 'notice', text: c.notice };
              if (!c.ok) {
                const hints = this.apiHints(c.output);
                result = {
                  ...result,
                  output: `${result.output}\n\n[automatic check \`${check}\` failed after this edit — fix it]\n${condenseOutput(c.output, 4000)}${hints ? `\n\n<api_reference>\n${hints}\n</api_reference>` : ''}`,
                  summary: `${result.summary ?? 'done'} · check failed`,
                };
              }
            } else if (
              this.mode === 'code' &&
              this.settings.checks.lspDiagnostics !== false &&
              typeof args.path === 'string' &&
              !opts.signal.aborted
            ) {
              const diag = await this.editDiagnostics(args.path);
              if (diag) {
                result = {
                  ...result,
                  output: `${result.output}\n\n[compiler errors in ${args.path} after this edit — fix them]\n${diag.text}`,
                  summary: `${result.summary ?? 'done'} · ${diag.errors} error${diag.errors === 1 ? '' : 's'}`,
                };
              }
            }
          }
          if (this.settings.hooks.some((h) => h.event === 'PostToolUse') && !opts.signal.aborted) {
            const h = await runHooks(this.settings.hooks, 'PostToolUse', {
              cwd: this.cwd,
              sessionId: this.id,
              tool: name,
              args,
              result: result.output,
              isError: result.isError,
              signal: opts.signal,
              sandbox: this.sandboxesProjectCommands(),
            });
            for (const w of h.warnings) yield { type: 'notice', text: w };
            if (h.block) result = { ...result, output: `${result.output}\n\n[hook feedback]\n${h.block}` };
          }
          // Every tool result has a token cap; the full output goes to a scratch file the model can read.
          const capped = capOutput(result.output, {
            tool: name,
            maxTokens: tool.maxOutputTokens ?? this.config.tools?.maxOutputTokens ?? 4000,
            model: this.model,
            scratchDir: join(scratchRoot(), this.id),
            hint: tool.outputHint,
          });
          if (capped.capped)
            result = { ...result, output: capped.text, summary: `${result.summary ?? 'done'} · long output saved` };
          pushResult(editedNote + result.output);
          yield { type: 'tool_end', id, name, label, result, ms: Date.now() - started };
          if (name === 'plan' && !result.isError) yield { type: 'plan', steps: this.plan };
          if (opts.signal.aborted) return;
          if (result.isError) yield* strike(name === 'run_command' ? 'commands kept failing' : `${name} kept failing`);
        }
        // A step whose calls all succeeded puts the turn back on track: only consecutive failing steps escalate.
        if (!stepFailed) strikes = 0;
        // A subagent's requests have since displaced this conversation from the server's cache.
        if (ranTask) lastThink = undefined;
        this.nextStep = stepFailed ? 'tool_error' : ranTask ? 'resume' : 'tool';
      }
      yield { type: 'notice', text: `Reached the step limit (${this.config.maxSteps}). Say "continue" to keep going.` };
    } finally {
      // Never leave an assistant tool call without a result (the next request would be malformed).
      this.repairDanglingCalls();
      // Record an interrupted reply so the model knows it was cut off (and doesn't resume it unasked).
      if (opts.signal.aborted && this.messages.at(-1)?.role !== 'assistant') {
        this.messages.push({
          role: 'assistant',
          content: `${partial.trim()}\n\n[Interrupted by the user — stop here unless asked to continue.]`.trim(),
        });
      }
      if (escalated && this.config.models.heavy !== startModel) {
        // Give the small model back for the next turn; the heavy one unloads on its short keep_alive.
        this.model = startModel;
      }
      this.save();
    }
  }

  /** Errors the language server reports for a file right after an edit (undefined when clean or unavailable). */
  private async editDiagnostics(path: string): Promise<{ text: string; errors: number } | undefined> {
    const abs = resolvePath(this.cwd, path);
    try {
      // A cold server (first edit) gets a few seconds to start; it keeps starting in the background either way.
      const client = await Promise.race([
        lspFor(this.cwd, abs, this.config.lsp),
        new Promise<undefined>((r) => setTimeout(r, 8000)),
      ]);
      if (!client) return;
      const diags = await client.diagnostics(abs, 6000);
      const errors = diags.filter((d) => (d.severity ?? 1) === 1);
      if (!errors.length) return;
      const text = formatDiagnostics(path, errors, 1, 20);
      const hints = this.apiHints(text);
      return { text: hints ? `${text}\n\n<api_reference>\n${hints}\n</api_reference>` : text, errors: errors.length };
    } catch {
      return;
    }
  }

  /** For "X has no member Y" errors on documented library types, the real members. */
  private apiHints(errors: string): string {
    if (this.config.apiDocs?.auto === false) return '';
    try {
      const idx = apiIndex(this.config, this.cwd);
      return idx ? missingMemberHints(idx, errors) : '';
    } catch {
      return '';
    }
  }

  /**
   * Whether hooks and configured checks (`afterEdit`, `verify`) run in the sandbox: in auto mode with it on and
   * available, nobody looks at what they do on each run, so they get the same profile as an unasked run_command.
   */
  private sandboxesProjectCommands(): boolean {
    return this.auto && this.config.sandbox && canSandbox;
  }

  private autoCheckAsked = new Set<string>();

  /** Detected build/test commands run project code, so they go through the same approval as run_command. */
  private async allowAutoCheck(
    command: string,
    approve: (r: ApprovalRequest) => Promise<ApprovalAnswer>,
  ): Promise<boolean> {
    const known = this.autoCheckOk.get(command);
    if (known !== undefined) return known;
    const args = { command };
    const need = this.needsApproval(runCommandTool, args, 'exec');
    if (need.deny) {
      this.autoCheckOk.set(command, false);
      return false;
    }
    if (!need.ask) {
      this.autoCheckOk.set(command, true);
      return true;
    }
    const rule = suggestRule('run_command', args, this.cwd);
    const answer = await approve({
      tool: runCommandTool,
      label: command,
      args,
      risk: 'exec',
      reason:
        'quail found this project\'s build command and wants to run it after edits, so compiler errors go straight back to the model (set checks.auto = "off" to stop)',
      rule,
    });
    const ok = answer === 'yes' || answer === 'always' || answer === 'project';
    if (answer === 'project' && rule) {
      saveRule(this.settings.key, rule);
      this.settings.rules.allow.push(rule);
    }
    if (ok) this.autoCheckAsked.add(command);
    this.autoCheckOk.set(command, ok);
    return ok;
  }

  private repairDanglingCalls() {
    for (let i = this.messages.length - 1; i >= 0; i--) {
      const m = this.messages[i];
      if (m.role === 'assistant' && m.tool_calls?.length) {
        const results = this.messages.slice(i + 1).filter((x) => x.role === 'tool').length;
        for (let k = results; k < m.tool_calls.length; k++)
          this.messages.push({
            role: 'tool',
            content: 'Interrupted by the user.',
            tool_name: m.tool_calls[k].function.name,
          });
        return;
      }
      if (m.role === 'user') return;
    }
  }
}

const SUMMARY_RE = /^<conversation_summary>[\s\S]*?<\/conversation_summary>\n\n/;
/** A summary of earlier turns, carried at the start of the first kept user message. */
function withSummary(summary: string, content: string): string {
  return `<conversation_summary>\n${summary}\n</conversation_summary>\n\n${content}`;
}

export interface AgentReport {
  conclusion: string;
  evidence: string[];
  files: string[];
}

const REPORT_SCHEMA = {
  type: 'object',
  properties: {
    conclusion: { type: 'string' },
    evidence: { type: 'array', items: { type: 'string' } },
    files: { type: 'array', items: { type: 'string' } },
  },
  required: ['conclusion', 'evidence', 'files'],
};

export function parseReport(raw: string): AgentReport | undefined {
  const t = raw.trim();
  const a = t.indexOf('{');
  const b = t.lastIndexOf('}');
  if (a < 0 || b <= a) return undefined;
  try {
    const j = JSON.parse(t.slice(a, b + 1)) as Record<string, unknown>;
    const list = (v: unknown) =>
      Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && !!x.trim()).slice(0, 20) : [];
    const conclusion = typeof j.conclusion === 'string' ? j.conclusion.trim() : '';
    return conclusion ? { conclusion, evidence: list(j.evidence), files: list(j.files) } : undefined;
  } catch {
    return undefined;
  }
}

export function renderReport(r: AgentReport): string {
  return [
    `Conclusion: ${r.conclusion}`,
    r.evidence.length ? `Evidence:\n${r.evidence.map((e) => `- ${e}`).join('\n')}` : '',
    r.files.length ? `Files: ${r.files.join(', ')}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}
