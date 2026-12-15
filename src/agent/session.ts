import { randomUUID } from 'node:crypto';
import { join, relative, resolve } from 'node:path';
import type { Message, Tool, ToolCall } from 'ollama';
import { isHarnessMessage, LEADING_SUMMARY } from '../attachments';
import type { Checkpoints } from '../checkpoints';
import { autoVerify } from '../checks';
import { todayString } from '../clock';
import {
  type Config,
  DEFAULTS,
  type HookEvent,
  isProjectMode,
  keepAlive,
  type Mode,
  numCtx,
  reasoningReplay,
  requestCtx,
  routeModel,
} from '../config';
import type { MapDisplay } from '../interaction/map';
import { INTERRUPTED_NOTE } from '../interaction/strip';
import { BackendError, type RequestMetrics, type Think } from '../llm/backend';
import { calibration } from '../llm/calibration';
import { chatStream, listModels, loadedModelsWithin, makeRoomFor, modelSeesImages, type Stats } from '../llm/client';
import { lastModelUse, type ModelUse, modelsUsed, modelsUsedSince } from '../llm/modeluse';
import { missingKey, remoteModel } from '../llm/providers';
import { localSampling } from '../localmodels';
import { stopLspIn } from '../lsp';
import type { Viewer3d } from '../model3d/viewer';
import { canSandbox, pathRunsFromWritable } from '../sandbox';
import { loadSettings, type Rules, readBlocked, runHooks, type Settings, saveRule, suggestRule } from '../settings';
import { type CompactedCount, deleteSessions, saveSession } from '../store/db';
import { SessionPerf, type StepType, setTelemetry } from '../telemetry';
import { estimateTokens } from '../tokens';
import { targetPath } from '../tools/edit';
import { pruneImages } from '../tools/images';
import { toolSurface } from '../tools/meta';
import { capOutput, scratchRoot } from '../tools/output';
import { exitPlanTool, numberedSteps, renderPlan, stepsFromText } from '../tools/plan';
import {
  type PlanStep,
  parseArgs,
  type Risk,
  type ToolContext,
  type ToolDef,
  type ToolResult,
  toOllamaTool,
} from '../tools/registry';
import { SCREEN_TOOL } from '../tools/screen';
import { killJobsIn, runCommandTool, takeJobNotices } from '../tools/shell';
import { view3dTool } from '../tools/view3d';
import { normalizeText } from '../util/text';
import { type Approval, approvalFor } from './approval';
import { AutoCheckGate } from './autocheck';
import {
  type CompactOutcome,
  compactionNeed,
  compactionPrompt,
  dropOldToolOutput,
  keepFrom,
  keptTurns,
  mergePinned,
  messageTokens,
  PINNED_SCHEMA,
  type PinnedFacts,
  parsePinned,
  renderPinned,
  withSummary,
} from './compaction';
import { continuation } from './continuation';
import { callTaint, EgressGuard, egressReason, outputTaint, UNKNOWN_COMPACTED } from './egress';
import { EgressPolicy } from './egresspolicy';
import type { AgentEvent, ApprovalAnswer, ApprovalRequest } from './events';
import { editFeedback, runVerify } from './feedback';
import {
  announcesNextStep,
  browserTools,
  CONTINUE_MESSAGE,
  FINISH_CHECK_MESSAGE,
  isUiPath,
  tryItMessage,
} from './finishnudges';
import { RequestRecorder } from './recorder';
import { foreignModels, otherProgramNotice, PS_TIMEOUT_MS, type ReloadCause, reloadVerdict } from './reloadcause';
import { type AgentReport, parseReport, REPORT_SCHEMA } from './report';
import {
  type BuiltRequest,
  buildRequest,
  canonicalMessage,
  type FrozenPrefix,
  freezeTools,
  type ReasoningReplay,
  type StoredMessage,
} from './request';
import { matchesRerunPrefix, RERUN_DECLINED, RERUN_NOTE, rerunPrefix } from './rerun';
import { restartableServer } from './restart';
import { ownerTurnCount, titleFrom, touchedPlan } from './revise';
import { withSpokenContext } from './spoken';
import { projectPath, stuckNote } from './stuck';
import { runSubagent } from './subagent';
import { observeThinkToggle, routeThinking, storedToggleUnsafe } from './think';
import {
  admitCall,
  approvedPathFor,
  CallAnswer,
  declinedResult,
  INTERRUPTED_BEFORE_RUN,
  INTERRUPTED_BY_USER,
  runWithProgress,
  WRITE_TOOLS,
} from './toolcall';
import { abortableDelay, type StepFailure, stepFailure } from './turn';
import { TurnState } from './turnstate';
import { type Trip, Watchdog } from './watchdog';

export { type Approval, approvalFor } from './approval';

export type { AgentEvent, ApprovalAnswer, ApprovalRequest } from './events';
export { type AgentReport, parseReport, renderReport } from './report';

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
  /**
   * The egress taint saved with the session: text when it read something, '' when it read nothing, null when it was
   * saved before quail kept it.
   */
  egress?: string | null;
  /** The pinned facts and summary a saved session carried (see saveSession); absent for one saved before they were kept. */
  pinned?: PinnedFacts;
  summary?: string;
  /**
   * What compaction had taken from the front of a saved session; null when it was saved before quail kept that, and
   * absent for a new conversation.
   */
  compacted?: CompactedCount | null;
  /** Subagents: don't persist, don't run turn-level hooks or verify. */
  ephemeral?: boolean;
  /** Extra permission rules from the command line. */
  rules?: Partial<Rules>;
  /** The conversation's 3D viewer, shared by every Session the conversation passes through (/code, /chat). */
  viewer3d?: Viewer3d;
}

/** What a running turn needs from its caller: a way to cancel it, and a human to approve calls. */
interface TurnOptions {
  signal: AbortSignal;
  approve: (r: ApprovalRequest) => Promise<ApprovalAnswer>;
  /**
   * A person answers `approve` as the turn runs (the terminal UI). Only then does quail offer to rerun a command the
   * sandbox blocked; headless runs and the server return the sandbox hint instead (fail closed).
   */
  interactive?: boolean;
  /**
   * What the UserPromptSubmit hooks said about this message when they were run ahead of the turn (Session.promptHook),
   * so they run once. /retry and /edit ask first: they cut the conversation before the message is sent again.
   */
  hooked?: PromptHook;
}

/** A turn's options, with what goes with the message that starts it. */
type MessageOptions = TurnOptions & {
  images?: string[];
  spoken?: boolean;
  /** The owner's own words in the message, and the paths in them that aren't theirs (StoredMessage). */
  ownWords?: string;
  unread?: string[];
};

/** The UserPromptSubmit hooks' verdict on a message; `outcome` is undefined when no such hook is set. */
export interface PromptHook {
  outcome: Awaited<ReturnType<typeof runHooks>> | undefined;
}

/** The notice a blocked message gets, in the transcript and as a refused /retry or /edit. */
export const blockedByHook = (why: string) => `A UserPromptSubmit hook blocked this message: ${why}`;

export class Session {
  /** Models seen re-reading the prompt on a think toggle this session: the router leaves them alone. */
  private toggleUnsafe = new Set<string>();
  id: string;
  config: Config;
  mode: Mode;
  cwd: string;
  model: string;
  think: boolean;
  auto: boolean;
  /** Sampling seed for every request this session makes; unset in normal use (set by `quail eval --runs`). */
  seed?: number;
  /** How long to wait before asking a busy hosted provider (429 or 5xx) once more. */
  hostedRetryMs = 5000;
  tools: ToolDef[];
  messages: Message[];
  /** Messages compaction has removed from the front of this conversation (see position). */
  private compactedAway = 0;
  /**
   * How many of the owner's messages compaction has summarised away. Message numbers (/edit, /delete, the page's
   * buttons) count from the conversation's first message, so they stay the same across a compaction.
   */
  compactedTurns = 0;
  /**
   * False for a conversation saved compacted by a quail that did not keep compactedAway: its positions may not be
   * the ones its checkpoints recorded, so /retry and /rewind refuse rather than put back another turn's files (#211).
   */
  positionsKnown = true;
  summary = '';
  title: string | null;
  lastPromptTokens = 0;
  /**
   * What the user said "don't ask again" to this session: a tool's name for the whole tool, and for run_command the
   * rule its answer named (`run_command(npm test*)`), never the whole tool (see allowForSession).
   */
  allowed = new Set<string>();
  /**
   * Tool calls the model wrote as text, recovered by the parser rather than sent in the native field. Text can be
   * quoted from a file or a web page the model just read, so such a call always asks before it changes anything
   * (owner decision D3.3). Kept outside the message so the history sent back stays byte-identical.
   */
  private textCalls = new WeakSet<ToolCall>();
  /**
   * Command prefixes the user said to run outside the sandbox this session ("don't ask again" on the rerun dialog):
   * a matching auto-run command runs unsandboxed from the start (see matchesRerunPrefix).
   */
  unsandboxed: string[][] = [];
  /** Whether this conversation has read a secret or a file outside the project (shared with its subagents). */
  egress = new EgressGuard();
  /** The conversation's 3D part and scene (view3d); saved with the session. */
  viewer3d?: Viewer3d;
  /** The egress guard's rules for this session's calls, commands and checks (see egresspolicy.ts). */
  private policy = new EgressPolicy(this);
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
  /** Git branch and the last status the model was shown (code and work mode send it again when it changes). */
  gitBranch = '';
  /** Files with uncommitted changes at the last snapshot (the fullscreen header shows it). */
  gitChanges = 0;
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
  private lastReminder = '';
  private lastReminderAt = 0;
  /** The "another program made Ollama reload the model" notice was shown; it is shown once per session. */
  private otherReloadNoticed = false;
  /** Detected build commands (checks.auto) the user allowed or declined this session. */
  private autoChecks = new AutoCheckGate();
  /** Telemetry per request; it reads the session's current model, turn and step for each record. */
  private recorder = new RequestRecorder(() => ({
    id: this.id,
    turns: this.turns,
    model: this.model,
    mode: this.mode,
    host: this.config.host,
    ephemeral: this.ephemeral,
    nextStep: this.nextStep,
    think: this.think,
    perf: this.perf,
  }));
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
    this.auto = isProjectMode(o.mode) && o.config.autoApprove;
    this.tools = o.tools;
    this.messages = o.messages ?? [];
    // A session saved while a tool ran (quit or the terminal closed mid-call) ends in a call with no result, which
    // servers reject. It gets the same interrupted result a cancelled turn gives.
    this.repairDanglingCalls();
    this.title = o.title ?? null;
    if (o.pinned) this.pinned = o.pinned;
    if (o.summary) this.summary = o.summary;
    if (o.compacted) {
      this.compactedAway = o.compacted.away;
      this.compactedTurns = o.compacted.turns;
    } else if (o.compacted === null) {
      // Saved without the count: one that never compacted has none to lose, and one that did holds a summary.
      this.positionsKnown = !this.summary && !this.messages.some((m) => LEADING_SUMMARY.test(m.content));
    }
    this.buildSystem = o.systemPrompt;
    this.beforeTurn = o.beforeTurn;
    this.makeAgent = o.makeAgent;
    this.ephemeral = !!o.ephemeral;
    this.cliRules = o.rules;
    this.viewer3d = o.viewer3d;
    this.settings = loadSettings(o.config, o.cwd, o.rules);
    // A resumed or mode-switched conversation may already hold what it read. A saved one also carries its taint; one
    // saved before quail kept it ('egress' null) that has been summarized may have read anything (fails closed).
    this.egress.note(o.egress ?? undefined);
    this.egress.scan(this.messages, o.cwd, (name) => this.tools.find((t) => t.name === name), this.viewer3d);
    const summarized = (m: Message) =>
      m.content.includes('<conversation_summary>') || (m.role === 'system' && m.content.startsWith('[summary]'));
    if (o.egress == null && this.messages.some(summarized)) this.egress.note(UNKNOWN_COMPACTED);
    // Code and work call the web tools themselves; automatic grounding is for ask and chat.
    this.grounding = isProjectMode(o.mode) ? 'off' : o.config.grounding;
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
  /** A subagent's parent's checkpoints: it takes none, but what its file tools replace is noted there. */
  parentCheckpoints?: Checkpoints;
  /** A subagent's parent's conversation id: the parent's /undo reverts what the subagent writes. */
  parentId?: string;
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
    const surface = toolSurface(this.tools, this.config.tools.surface);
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
    // What you typed, without the context quail added to it.
    if (!this.title) this.title = titleFrom(this.messages);
    this.store();
  }

  /** Write the conversation to the database as it is now. Best-effort: persistence never breaks the conversation. */
  private store() {
    try {
      saveSession(
        { id: this.id, mode: this.mode, model: this.model, title: this.title, cwd: this.cwd },
        this.messages,
        this.egress.taint ?? '',
        {
          pinned: this.pinned,
          summary: this.summary,
          checkpoints: this.checkpoints?.list,
          // Unknown stays unknown: saving 0 would claim positions this conversation can't vouch for.
          compacted: this.positionsKnown ? { away: this.compactedAway, turns: this.compactedTurns } : null,
          view3d: this.viewer3d?.saved,
        },
      );
    } catch {}
  }

  /**
   * Stop what this session started in its folder: the language servers rooted there and its background jobs. For
   * front ends that run a session and then move on (eval and bench tasks, a server forgetting a session); the
   * interactive app and `-p` stop everything at exit instead. Servers and jobs are per folder, not per session, so
   * another live session in the same folder loses them too (a language server restarts on its next use).
   */
  close() {
    stopLspIn(this.cwd);
    killJobsIn(this.cwd);
  }

  clear() {
    this.egress.reset();
    this.lastReminder = '';
    this.lastGitStatus = undefined;
    this.messages = [];
    this.compactedAway = 0;
    this.compactedTurns = 0;
    this.positionsKnown = true;
    this.recorder.markRewritten();
    this.perf = new SessionPerf();
    this.turns = 0;
    this.summary = '';
    this.pinned = { task: '', constraints: [], decisions: [], files: [], progress: '' };
    this.plan = [];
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
    return this.budgetFor(this.model);
  }

  /** The context budget `model` would have in this session (see contextBudget). */
  budgetFor(model: string): number {
    const ctx = numCtx(this.config, model);
    const measured = calibration(model).contextBudget?.tokens;
    return Math.max(1024, Math.min(measured ?? ctx, ctx) - this.replyRoom(ctx));
  }

  /** Tokens of a num_ctx window kept free for the reply. */
  private replyRoom(ctx: number): number {
    // A decode cap of 0 means no cap; the reply still needs room, as much as the default cap allows.
    return Math.min(this.config.watchdog.maxTokens || DEFAULTS.watchdog.maxTokens, Math.floor(ctx * 0.25));
  }

  /**
   * Whether to summarize the history before the next request, only drop older tool output, or neither. A summary is
   * a continuation of the whole conversation, so when the last prompt already filled num_ctx minus the reply's room
   * it cannot fit: Ollama truncates it and the summary is cut off at num_ctx. Measured on gpt-oss:20b (num_ctx
   * 32768) after an escalation: prompts of 32384 and 32087 tokens got summary requests that both stopped at exactly
   * 32768 tokens, so compaction came back unfinished and the history stayed too big. Trim instead.
   */
  shouldCompact(): 'summarize' | 'trim' | false {
    const need = compactionNeed(this.contextUsage, this.sinceCompaction, this.config.compaction);
    const ctx = this.numCtx;
    if (need === 'summarize' && this.lastPromptTokens > ctx - this.replyRoom(ctx)) return 'trim';
    return need;
  }

  /** What to tell the user when the context is full and there is no old tool output left to drop. */
  private fullContextNotice(): string {
    return `The conversation nearly fills ${this.model}'s context (num_ctx ${this.numCtx}) and there is no old tool output left to drop. Run /compact, or raise [context] for ${this.model}.`;
  }

  /** Estimated tokens of the next request on `model`: the frozen prefix plus the whole history. */
  private promptEstimate(model: string): number {
    const tokensOf = messageTokens(model, reasoningReplay(this.config, model));
    const prefix = estimateTokens(this.frozenPrefix.system + JSON.stringify(this.frozenPrefix.tools), { model });
    return prefix + this.messages.reduce((a, m) => a + tokensOf(m), 0);
  }

  /** Whether the history fits `model`'s budget without crossing the compaction trigger. */
  private fitsModel(model: string): boolean {
    return this.promptEstimate(model) <= this.budgetFor(model) * this.config.compaction.trigger;
  }

  /**
   * When the history is past the window and there is no tool output left to drop (a long chat), drop whole old turns
   * so the next request fits: otherwise Ollama truncates it silently, and can cut the system prompt (#16). The pinned
   * summary, if any, rides on the first kept message. One cache break, no model call. Returns the turns dropped (0
   * when only the latest turn is left, which is always kept).
   */
  dropOldTurns(): number {
    if (!this.messages.some((m) => m.role === 'user')) return 0;
    const tokensOf = messageTokens(this.model, reasoningReplay(this.config, this.model));
    const allowance = Math.max(
      512,
      Math.floor(this.contextBudget * this.config.compaction.target) -
        estimateTokens(this.frozenPrefix.system, { model: this.model }) -
        1500,
    );
    const cut = keepFrom(this.messages, allowance, tokensOf);
    if (cut <= 0) return 0;
    const turns = this.messages.slice(0, cut).filter((m) => m.role === 'user' && !isHarnessMessage(m.content)).length;
    const tail = this.messages.slice(cut);
    this.compactedTurns += ownerTurnCount(this.messages.slice(0, cut));
    this.messages = this.summary ? keptTurns(tail, this.summary, tokensOf) : tail;
    this.compactedAway += cut;
    this.recorder.markRewritten();
    // The dropped turns may have carried the reminder and the git status: the next message carries them again.
    this.lastReminder = '';
    this.lastGitStatus = undefined;
    const prefix = estimateTokens(this.frozenPrefix.system + JSON.stringify(this.frozenPrefix.tools), {
      model: this.model,
    });
    this.lastPromptTokens = prefix + this.messages.reduce((a, m) => a + tokensOf(m), 0);
    return Math.max(1, turns);
  }

  /** Replace tool output older than the last `keep` results with a one-line note. Returns tokens freed. */
  trimToolOutput(keep = 1): number {
    const { messages, freed } = dropOldToolOutput(this.messages, keep, (t) => estimateTokens(t, { model: this.model }));
    this.messages = messages;
    if (freed) {
      this.recorder.markRewritten();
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
   * `budget` sizes the result for another model's window (before handing the turn to the heavy model).
   */
  async compact(signal?: AbortSignal, o: { budget?: number } = {}): Promise<CompactOutcome> {
    const c = this.config.compaction;
    if (!this.messages.some((m) => m.role === 'user') || this.messages.length < 3) return 'nothing';
    // The cooldown starts only with a summary that was made: a /compact that was stopped or failed changed nothing,
    // so it must not hold off the next automatic one. The turn loop starts it after a failed automatic attempt.
    const tokensOf = messageTokens(this.model, reasoningReplay(this.config, this.model));
    // Keep whole turns from the end while they fit in the target (minus room for the summary).
    const allowance = Math.max(
      512,
      Math.floor((o.budget ?? this.contextBudget) * c.target) -
        estimateTokens(this.frozenPrefix.system, { model: this.model }) -
        1500,
    );
    const cut = keepFrom(this.messages, allowance, tokensOf);
    const asked = { count: this.messages.length, first: this.messages[0], last: this.messages.at(-1) };
    const raw = await this.continuation(compactionPrompt(this.pinned), {
      step: 'compaction',
      format: PINNED_SCHEMA,
      maxTokens: 2048,
      signal,
    });
    // A front end may have cut or added to the conversation while the summary was out (/compact from one client, a
    // delete from another). The summary then describes messages that are gone and `cut` points at the wrong place,
    // so nothing is kept from it: no summary, no pinned facts.
    const same =
      this.messages.length === asked.count && this.messages[0] === asked.first && this.messages.at(-1) === asked.last;
    if (!same) return 'changed';
    // The server stalled or cut the reply off; the turn loop's cooldown keeps it from retrying every step.
    if (raw === undefined) return 'unfinished';
    const facts = parsePinned(raw);
    if (!facts && !raw.trim()) return 'unfinished';
    this.pinned = mergePinned(
      this.pinned,
      facts ?? { task: '', constraints: [], decisions: [], files: [], progress: raw.trim().slice(0, 2000) },
    );
    this.summary = renderPinned(this.pinned);
    const trimmed = keptTurns(this.messages.slice(cut), this.summary, tokensOf);
    this.compactedTurns += ownerTurnCount(this.messages.slice(0, cut));
    this.messages = trimmed;
    this.compactedAway += cut;
    // Still over the target (one huge turn)? Keep only the newest tool result in full.
    if (trimmed.reduce((a, m) => a + tokensOf(m), 0) > allowance) this.trimToolOutput(1);
    this.recorder.markRewritten();
    // The summarised turns may have carried the reminder and the git status: the next message carries them again.
    this.lastReminder = '';
    this.lastGitStatus = undefined;
    this.sinceCompaction = 0;
    const systemTokens = estimateTokens(this.frozenPrefix.system + JSON.stringify(this.frozenPrefix.tools), {
      model: this.model,
    });
    this.lastPromptTokens = systemTokens + trimmed.reduce((a, m) => a + tokensOf(m), 0);
    return 'compacted';
  }

  /**
   * A summary the turn asks for on its own. It is optional, so it never ends the turn: a provider error (a 429 or 500
   * a main step would retry, a timeout, a bad request) becomes a notice and the history stays as it was. Either way a
   * summary that did not come back waits out the cooldown, so a failing server isn't asked at every step. An abort
   * still stops the turn. A /compact the owner types calls compact() directly and shows the error.
   */
  private async *compactAutomatically(signal?: AbortSignal, budget?: number): AsyncGenerator<AgentEvent> {
    const before = this.contextUsage;
    try {
      if ((await this.compact(signal, { budget })) === 'compacted') return yield { type: 'compacted', before };
    } catch (e) {
      if (signal?.aborted) throw e;
      const why = e instanceof Error ? e.message : String(e);
      yield { type: 'notice', text: `The summary failed (${why}), so the conversation is unchanged.`, tone: 'info' };
    }
    this.sinceCompaction = 0;
  }

  /**
   * A number for a point in the conversation that survives compaction. Message indices shift down when compaction
   * removes the oldest messages, so a checkpoint stores this instead of an index and maps it back with indexAt.
   */
  position(index = this.messages.length): number {
    return index + this.compactedAway;
  }

  /**
   * Count positions as `from` does. For a session that carries the same conversation on (a mode switch): the
   * checkpoints it takes over recorded positions there, and each must go on naming the same message here.
   */
  continuePositions(from: Session) {
    this.compactedAway = from.compactedAway;
    this.positionsKnown = from.positionsKnown;
  }

  /**
   * The index in `messages` of a position from `position`, or undefined when it is gone: its turn was summarised
   * away, or it is past the end. Index 0 is refused once compaction has run, since truncating there would also
   * drop the summary carried by the first kept message.
   */
  indexAt(position: number): number | undefined {
    const index = position - this.compactedAway;
    if (index > this.messages.length) return undefined;
    if (this.compactedAway > 0 && index < 1) return undefined;
    return index;
  }

  /** Drop history after `count` messages (rewind). The next request legitimately diverges from the last one. */
  truncate(count: number) {
    this.messages = this.messages.slice(0, count);
    this.recorder.markRewritten();
  }

  /**
   * Cut the conversation back to its first `count` messages (/retry, /edit, /delete, /rewind) and bring everything
   * that points into it into line, so the next request and the saved copy describe the same conversation:
   *
   * - The request stays a prefix of the old one: nothing before the cut is touched.
   * - A title taken from a dropped first message is taken again from what is left; a title from /rename is kept.
   * - Checkpoints of dropped turns are kept, so /rewind can still put their files back, but they now point at the
   *   cut: left pointing past it, a later /rewind would truncate a regrown conversation in the middle of a turn.
   * - The plan goes when a dropped turn wrote or ticked it: its steps describe work the model can no longer see.
   * - The context count goes to 0 until the next reply is measured, as after /clear: it is the server's measurement
   *   (docs/desktop/helper.md), and an estimate here would read about a fifth high on a client's meter.
   * - The saved copy is rewritten. With nothing left the saved conversation is removed, as a new one is not saved
   *   before its first message; one that still has a compaction summary is kept, empty, with the summary, and so
   *   is one whose first message is about to be sent again (`resending`: /retry, /edit), which keeps its row, id
   *   and creation time.
   *
   * What the conversation has read (the egress taint) is kept: a dropped turn may have shaped what is left. The
   * files dropped turns changed are not touched; the caller says so.
   */
  cutTo(count: number, o: { resending?: boolean } = {}) {
    const derivedTitle = this.title !== null && this.title === titleFrom(this.messages);
    const dropped = this.messages.slice(count);
    this.truncate(count);
    // The message that carried the reminder or the current git status may be gone, so the next message carries
    // them again. They are the only "already sent" memos: the time, memories and API notes are built per message.
    this.lastReminder = '';
    this.lastGitStatus = undefined;
    if (touchedPlan(dropped)) this.plan = [];
    if (derivedTitle) this.title = titleFrom(this.messages);
    const end = this.position();
    for (const cp of this.checkpoints?.list ?? []) cp.messageCount = Math.min(cp.messageCount, end);
    this.lastPromptTokens = 0;
    if (this.ephemeral) return;
    if (this.messages.length || this.summary || o.resending) return this.store();
    try {
      deleteSessions([this.id]);
    } catch {}
  }

  /**
   * `content` for a message about to be stored, with the compaction summary in front when no message carries it any
   * more: a cut took the message that did (/delete, /edit or /rewind back to the first kept turn), or the
   * conversation was saved empty and resumed. Whatever is stored next carries it, a `!` shell run included, so the
   * summary is on the first message again and there is never more than one.
   */
  private carryingSummary(content: string): string {
    if (!this.summary || this.messages.some((m) => LEADING_SUMMARY.test(m.content))) return content;
    return withSummary(this.summary, content);
  }

  /**
   * Add a `!` shell run to the conversation: its output in the user's role (`context`, from shellContext) and the
   * short acknowledgement that keeps the roles alternating. Not a turn: no model call, and never a numbered message.
   */
  addShellRun(context: string, acknowledgement: string) {
    this.messages.push({ role: 'user', content: this.carryingSummary(context) });
    this.messages.push({ role: 'assistant', content: acknowledgement });
    this.save();
  }

  private needsApproval(
    t: ToolDef,
    args: Record<string, unknown>,
    risk: Risk,
    taint = this.policy.callEgress(t, args),
    recovered = false,
  ): Approval {
    return approvalFor(t, args, risk, {
      recovered,
      rules: this.settings.rules,
      cwd: this.cwd,
      ctx: this.ctx(new AbortController().signal),
      auto: this.auto,
      allowed: this.allowed,
      autoApproveNetwork: this.config.autoApproveNetwork,
      egress: taint,
      egressExempt: taint ? this.policy.egressExempt() : undefined,
      egressOffline: taint ? this.policy.canRunOffline() : undefined,
    });
  }

  /**
   * Whether a deny rule covers the part the 3D viewer has open, or the file of a saved part it failed to reopen
   * (Viewer3d.lastPath, whose notice names it), judged exactly as a view3d call on that file is (approvalFor through
   * needsApproval). Then nothing derived from the part may reach the model or a client: not the <context> lines, not
   * the scene, not the mesh.
   */
  viewerDenied(): boolean {
    const path = this.viewer3d?.path ?? this.viewer3d?.lastPath;
    if (path === undefined) return false;
    const judged: ToolDef = { ...view3dTool, ruleTarget: () => path };
    return this.needsApproval(judged, { action: 'info' }, 'safe').deny !== undefined;
  }

  /** The context tools run with. `approved` is a path the user just approved this call to read (see readBlocked). */
  private ctx(signal: AbortSignal, approved?: string): ToolContext {
    return {
      cwd: this.cwd,
      config: this.config,
      signal,
      conversation: this.parentId ?? this.id,
      plan: this.plan,
      setPlan: (p) => (this.plan = p),
      readBlocked: (tool, abs) => readBlocked(this.settings.rules, tool, abs, this.cwd, approved),
      canSeeImages: () => modelSeesImages(this.config.host, this.model),
      viewer3d: this.viewer3d,
      // Without checkpoints nothing can bring a deleted file back, so `rm -rf` keeps asking (see classifyCommand).
      deleteRecoverable: this.checkpoints ? (paths) => this.checkpoints?.canRestore(paths) ?? false : undefined,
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
    // Not a subagent: it shares its parent's folder, and a notice taken there is used up in a conversation that never
    // started the job, so the parent would not hear that its server died (#194). It is told after the task instead.
    if (isProjectMode(this.mode) && !this.ephemeral) parts.push(...takeJobNotices(this.cwd));
    // The date in the frozen system prompt went stale (a session running past midnight).
    if (this.prefix && this.prefixDate && todayString() !== this.prefixDate)
      parts.push(`Today is now ${todayString()}.`);
    return parts.length ? `<reminder>\n${parts.join('\n\n')}\n</reminder>` : '';
  }

  /** Run a subagent (the task tool) to completion and return its report. */
  private async runAgent(
    name: string,
    task: string,
    signal: AbortSignal,
    progress: (t: string) => void,
    approve: (r: ApprovalRequest) => Promise<ApprovalAnswer>,
    interactive?: boolean,
  ): Promise<ToolResult> {
    const child = this.makeAgent?.(this, name);
    if (!child) return { output: `Could not start the ${name} agent.`, isError: true };
    return runSubagent(child, { name, task, parentModel: this.model, signal, progress, approve, interactive });
  }

  /** A subagent's result as {conclusion, evidence, files}, requested as one more (cached) turn of its conversation. */
  async report(signal?: AbortSignal): Promise<AgentReport | undefined> {
    const raw = await this.continuation(
      '[report] Give your result to the main agent as JSON: conclusion (the direct answer or outcome), evidence (short facts that support it, with path:line where you can), files (paths that matter). Only what you found; no process.',
      { step: 'report', format: REPORT_SCHEMA, maxTokens: 1500, signal },
    );
    return raw === undefined ? undefined : parseReport(raw);
  }

  /** One more turn of this conversation, answered as JSON (see continuation()); `step` labels its telemetry. */
  private async continuation(
    instruction: string,
    o: { step: StepType; format: object; maxTokens: number; signal?: AbortSignal },
  ): Promise<string | undefined> {
    const source = {
      config: this.config,
      model: this.model,
      prefix: this.frozenPrefix,
      history: this.messages,
      recorder: this.recorder,
      stallSec: this.config.watchdog.requestSec,
    };
    const prevStep = this.nextStep;
    this.nextStep = o.step;
    try {
      return await continuation(source, instruction, o);
    } catch (e) {
      return await this.continuationAfterLoss(e, () => continuation(source, instruction, o), o.signal);
    } finally {
      this.nextStep = prevStep;
    }
  }

  /**
   * A continuation whose server could not be reached. Like a main-loop step, a local server quail started is started
   * again and the request is tried once more; otherwise (or if the retry fails too) the answer is undefined, which
   * compaction reports as unfinished and a subagent as no report, so a summary or report never ends the turn on its
   * own. The next main-loop request meets the same server and says what is wrong. Anything else is rethrown.
   */
  private async continuationAfterLoss(
    e: unknown,
    retry: () => Promise<string | undefined>,
    signal?: AbortSignal,
  ): Promise<string | undefined> {
    if (!(e instanceof BackendError) || e.kind !== 'unavailable' || signal?.aborted) throw e;
    const server = restartableServer(this.config, this.model);
    if (!server) return undefined;
    try {
      await server.restart(e);
      return await retry();
    } catch {
      return undefined;
    }
  }

  /** A request's estimated size, and how much of it the server has to read before the first token. */
  private requestEvent(req: { messages: Message[]; tools?: Tool[] }): AgentEvent {
    const { fresh, first } = this.recorder.unseen(req.messages);
    const est = (ms: unknown[]) => estimateTokens(JSON.stringify(ms), { model: this.model, headroom: 0 });
    return {
      type: 'request',
      promptTokens: est(req.messages) + est(req.tools ?? []),
      newTokens: est(fresh) + (first ? est(req.tools ?? []) : 0),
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

  /**
   * Run one user turn: model → tools → model … until the model answers without tool calls. However the turn ends
   * (answered, failed, interrupted, blocked by a hook), the checkpoint taken before it is settled: what the turn's
   * tool calls changed is noted as quail's, so a later /rewind or /retry can tell it from changes made outside
   * quail. It is done here, not by each front end, so the terminal, the hub and headless runs cannot differ.
   */
  async *run(input: string, opts: MessageOptions): AsyncGenerator<AgentEvent> {
    try {
      yield* this.turnEvents(input, opts);
    } finally {
      void this.checkpoints?.settle();
    }
  }

  private async *turnEvents(input: string, opts: MessageOptions): AsyncGenerator<AgentEvent> {
    // A finished plan belongs to the previous task.
    if (this.plan.length && this.plan.every((p) => p.status === 'done')) this.plan = [];
    const startModel = this.model;
    this.turn = {};
    this.model = routeModel(this.config, this.model); // /model may have picked a name the profile routes
    this.turns++;
    this.nextStep = 'user';

    let extra: string | undefined;
    // beforeTurn records the git status it put in `extra` as told; a message a hook blocks never reaches the model.
    const toldGitStatus = this.lastGitStatus;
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

    // Said aloud in Talk mode: the message's own <context> asks for a spoken answer (never the cached prefix).
    if (opts.spoken) extra = withSpokenContext(extra);

    const h = (opts.hooked ?? (await this.promptHook(input, opts.signal))).outcome;
    if (h) {
      for (const w of h.warnings) yield { type: 'notice', text: w };
      if (h.block) {
        this.lastGitStatus = toldGitStatus;
        yield { type: 'notice', text: blockedByHook(h.block) };
        return;
      }
      if (h.context.length)
        extra = [extra, `<hook_context>\n${h.context.join('\n')}\n</hook_context>`].filter(Boolean).join('\n\n');
    }

    // `at` is for the transcript a client draws (StoredMessage); buildRequest never sends it.
    const userMsg: StoredMessage = { role: 'user', content: extra ? `${extra}\n\n${input}` : input, at: Date.now() };
    userMsg.content = this.carryingSummary(userMsg.content);
    if (opts.ownWords !== undefined) userMsg.ownWords = opts.ownWords;
    if (opts.unread?.length) userMsg.unread = opts.unread;
    if (opts.images?.length) userMsg.images = opts.images;
    this.messages.push(userMsg);
    // On disk before the first model call: a turn that is killed (kill -9, a crash) keeps what the user typed.
    this.save();
    // After beforeTurn: on the first turn this freezes the system prompt, which includes the tree-sitter repo map that
    // code mode's beforeTurn waits for.
    const state = new TurnState(this.callable());

    try {
      for (let step = 0; step < this.config.maxSteps; step++) {
        const compaction = this.shouldCompact();
        if (compaction === 'summarize') {
          yield { type: 'compacting' };
          yield* this.compactAutomatically(opts.signal);
        } else if (compaction === 'trim') {
          let dropped = 0;
          if (this.trimToolOutput()) yield { type: 'notice', text: 'Context nearly full — dropped older tool output' };
          else if ((dropped = this.dropOldTurns())) {
            const turns = `${dropped} oldest turn${dropped === 1 ? '' : 's'}`;
            const kept = this.summary ? ', keeping the summary of what came before' : '';
            yield { type: 'notice', text: `Context full — dropped the ${turns}${kept}. /compact summarises instead.` };
          } else if (!state.fullContextNoticed) {
            // Nothing left to drop, and a summary may not fit either: say so once instead of retrying in silence.
            state.fullContextNoticed = true;
            yield { type: 'notice', text: this.fullContextNotice() };
          }
        }
        this.sinceCompaction++;

        state.partial = '';
        this.writeReminder();
        const answered = yield* this.requestStep(state, step, opts);
        if (answered === 'stop') return;
        if (answered === 'retry') continue;
        const assistant = answered.reply;
        const calls = assistant?.tool_calls ?? [];
        if (!calls.length) {
          if ((yield* this.finishStep(assistant, state, opts)) === 'done') return;
          continue;
        }

        const ranTask = calls.some((c) => c.function.name === 'task');
        if ((yield* this.runToolCalls(calls, state, opts, answered.cutOffAt)) === 'stop') return;
        state.endStep();
        // A subagent's requests have since displaced this conversation from the server's cache.
        if (ranTask) state.lastThink = undefined;
        this.nextStep = state.stepFailed ? 'tool_error' : ranTask ? 'resume' : 'tool';
      }
      yield { type: 'notice', text: this.stepLimitNotice(opts), ends: true };
    } finally {
      // Never leave an assistant tool call without a result (the next request would be malformed).
      this.repairDanglingCalls();
      // Record an interrupted reply so the model knows it was cut off (and doesn't resume it unasked).
      if (opts.signal.aborted && this.messages.at(-1)?.role !== 'assistant') {
        // Stamped like every other stored reply, so a reopened conversation shows when it was cut off.
        const cut: StoredMessage = {
          role: 'assistant',
          content: `${state.partial.trim()}\n\n${INTERRUPTED_NOTE}`.trim(),
          at: Date.now(),
        };
        this.messages.push(cut);
      }
      if (state.escalated && this.config.models.heavy !== startModel) {
        // Give the small model back for the next turn; the heavy one unloads on its short keep_alive.
        this.model = startModel;
      }
      this.save();
    }
  }

  /**
   * Reminders are written into the history (once, when they change) rather than patched onto a copy of the last
   * message: every earlier byte of the request then stays identical turn to turn, so llama.cpp / vLLM / Ollama can
   * reuse their cached prefix instead of re-reading the whole conversation. An unchanged reminder is repeated only
   * once it has drifted well back in the context.
   *
   * It is appended to the newest message, which the server hasn't read yet (the user's message or the step's tool
   * results), so no cached byte changes; test/agent.test.ts checks each request extends the one before. A separate
   * reminder message was considered and rejected: it adds a user turn the local model must make sense of between a
   * tool result and its reply, and every harness-message path (/retry, titles, resume) would have to know it, for
   * no cache gain. Only after a failed request whose retry sees a changed reminder does an already-sent message
   * change, and then only that last message is read again.
   */
  private writeReminder() {
    const note = this.reminder();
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
  }

  /**
   * This step's model request, streamed through the watchdog (a stall limit, a decode cap and a loop detector). The
   * reply, when one came back, is already in history. A request that failed in a way worth one more try (cut off,
   * the local server stopped, the watchdog tripped) returns 'retry' with the next step set up; 'stop' ends the turn.
   */
  private async *requestStep(
    state: TurnState,
    step: number,
    opts: TurnOptions,
  ): AsyncGenerator<AgentEvent, { reply?: Message; cutOffAt?: number } | 'retry' | 'stop'> {
    const reasoning = reasoningReplay(this.config, this.model);
    const req = buildRequest({ prefix: this.frozenPrefix, history: this.messages, reasoning });
    const stepThink = state.noThinkOnce
      ? false
      : routeThinking({
          enabled: this.think,
          step: this.nextStep,
          policy: this.config.thinking.policy,
          toggleUnsafe: this.toggleUnsafe.has(this.model) || storedToggleUnsafe(this.model),
        });
    state.noThinkOnce = false;
    // A model with recommended sampling (Qwen4) gets it in place of the mode's temperature. Sampling is not part of
    // the prompt, so the cached prefix is unaffected when thinking, and so the sampling, changes between steps.
    const { temperature, ...sampling } = localSampling(this.config, this.model, !!stepThink) ?? {
      temperature: this.config.temperature[this.mode],
    };
    yield this.requestEvent(req);
    const prevUse = lastModelUse(this.config.host, this.model);
    const sentAt = Date.now();
    const limits = this.config.watchdog;
    const watch = new Watchdog(limits.requestSec, opts.signal);
    const started = Date.now();
    let reply: Message | undefined;
    let cutOffAt: number | undefined;
    let failed: StepFailure | undefined;
    try {
      for await (const ev of chatStream(this.config.host, {
        model: this.model,
        messages: req.messages,
        tools: req.tools,
        think: stepThink,
        numCtx: requestCtx(this.config, this.model),
        keepAlive: keepAlive(this.config, this.model),
        temperature,
        sampling,
        // A retry (after a rejected tool call or a reply cut off mid-stream) goes without the seed: the same seed on
        // the same prompt tends to reproduce the same reply. The seed is a sampling option, not part of the prompt,
        // so the cached prefix is unaffected.
        seed: state.badToolCallRetried || state.cutOffRetried ? undefined : this.seed,
        maxTokens: limits.maxTokens > 0 ? limits.maxTokens : undefined,
        replayThinking: reasoning === 'preserve',
        extraToolNames: this.surface?.extras.map((t) => t.name),
        signal: watch.signal,
      })) {
        if (ev.type === 'done') {
          const m = ev.message;
          if (ev.stats.recoveredCalls) for (const c of m.tool_calls ?? []) this.textCalls.add(c);
          const reload = await this.reloadCause(ev.stats.metrics, step, prevUse, sentAt);
          if (reload?.notice) yield { type: 'notice', text: reload.notice };
          // Out of tokens while still thinking: nothing usable came back.
          if (ev.stats.metrics.doneReason === 'length' && !m.tool_calls?.length && !m.content.trim()) {
            watch.tripped = 'decode_cap';
            this.recorder.record(
              req.messages,
              req.tools ?? [],
              ev.stats,
              m,
              state.byName,
              step,
              stepThink,
              watch.tripped,
              undefined,
              reload?.cause,
            );
            break;
          }
          reply = m;
          // A reply that hit the decode cap while writing tool calls: only its last call can be cut off (see
          // cutOffCall). The cap is the number the model is told about, so it is only known when one is set.
          const hitCap = ev.stats.metrics.doneReason === 'length' && limits.maxTokens > 0;
          cutOffAt = hitCap && m.tool_calls?.length ? limits.maxTokens : undefined;
          yield* this.acceptReply(m, ev.stats, req, { state, step, stepThink, reasoning, reloadCause: reload?.cause });
        } else if (ev.type === 'progress') watch.progress('');
        else {
          if (ev.type === 'text') state.partial += ev.text;
          watch.progress(ev.text);
          yield ev;
        }
      }
    } catch (e) {
      if (!watch.tripped || opts.signal.aborted) failed = stepFailure(e, state, opts.signal, this.config, this.model);
    } finally {
      watch.stop();
    }
    if (failed === 'cut_off') {
      state.cutOffRetried = true;
      state.partial = '';
      this.nextStep = 'retry';
      yield { type: 'notice', text: 'The reply was cut off — trying again', discard: true };
      return 'retry';
    }
    if (failed === 'bad_tool_call') {
      state.badToolCallRetried = true;
      state.partial = '';
      this.nextStep = 'retry';
      yield { type: 'notice', text: "The server couldn't read the model's tool call — trying again", discard: true };
      return 'retry';
    }
    if (failed === 'hosted_busy') {
      state.hostedRetried = true;
      state.partial = '';
      this.nextStep = 'retry';
      const seconds = Math.round(this.hostedRetryMs / 1000);
      yield { type: 'notice', text: `The provider is busy — trying again in ${seconds}s`, discard: true };
      await abortableDelay(this.hostedRetryMs, opts.signal);
      return 'retry';
    }
    if (failed) {
      state.serverRestarted = true;
      const server = restartableServer(this.config, this.model)!;
      yield {
        type: 'notice',
        text: `Lost the connection to ${server.name} — restarting it and trying again`,
        discard: true,
      };
      await server.restart(failed);
      state.partial = '';
      this.nextStep = 'retry';
      return 'retry';
    }
    const { tripped } = watch;
    if (tripped) {
      if (tripped !== 'decode_cap') this.recorder.trip(step, stepThink, tripped, Date.now() - started);
      return yield* this.afterTrip(tripped, state, limits);
    }
    state.partial = '';
    state.cutOffRetried = false; // the step finished: a cut-off at a later step gets its own retry
    state.badToolCallRetried = false;
    state.hostedRetried = false;
    return { reply, cutOffAt };
  }

  /**
   * Why the model reloaded for this request, when it did, and the user's notice the first time another program is
   * the cause. Only a slow reload in the middle of a turn asks Ollama what it has loaded (one quick /api/ps call), so
   * normal steps wait for nothing; a failed call leaves the cause unknown and says nothing. `prevUse` is quail's
   * previous request to this model, `sentAt` when this one was sent. The notice is an event for the user, never a
   * message the model sees: the conversation and its cached prefix are untouched.
   */
  private async reloadCause(
    m: RequestMetrics,
    step: number,
    prevUse: ModelUse | undefined,
    sentAt: number,
  ): Promise<{ cause: ReloadCause; notice?: string } | undefined> {
    const { host } = this.config;
    const verdict = reloadVerdict({
      model: this.model,
      metrics: m,
      step,
      prevUse,
      sentAt,
      keepAlive: keepAlive(this.config, this.model),
      usedSince: (seq) => modelsUsedSince(host, seq),
    });
    if (verdict !== 'ask') return verdict && { cause: verdict };
    const loaded = await loadedModelsWithin(host, PS_TIMEOUT_MS);
    const foreign = loaded ? foreignModels(loaded, [this.model, ...modelsUsed(host)], this.config.aliases) : [];
    if (!foreign.length) return { cause: 'unknown' };
    if (this.otherReloadNoticed) return { cause: 'other' };
    this.otherReloadNoticed = true;
    return { cause: 'other', notice: otherProgramNotice(this.model, m.loadMs, foreign) };
  }

  /** A runaway request was cancelled: retry it once without thinking (on Ollama the only hard limit on reasoning). */
  private async *afterTrip(
    tripped: Trip,
    state: TurnState,
    limits: Config['watchdog'],
  ): AsyncGenerator<AgentEvent, 'retry' | 'stop'> {
    state.partial = '';
    const what =
      tripped === 'timeout'
        ? `stalled for ${limits.requestSec}s`
        : tripped === 'loop'
          ? 'started repeating itself'
          : `hit the ${limits.maxTokens}-token limit while thinking`;
    if (state.watchdogRetried) {
      yield {
        type: 'notice',
        text: `The model ${what} again — stopped. Try rephrasing, /heavy, or raise watchdog limits in the config.`,
        ends: true,
      };
      return 'stop';
    }
    state.watchdogRetried = true;
    state.noThinkOnce = true;
    this.nextStep = 'retry';
    yield { type: 'notice', text: `The model ${what} — retrying without thinking`, discard: true };
    return 'retry';
  }

  /** The model's reply arrived: record it, learn from a think toggle, update the context size, and store it. */
  private *acceptReply(
    m: Message,
    stats: Stats,
    req: BuiltRequest,
    o: {
      state: TurnState;
      step: number;
      stepThink: Think | undefined;
      reasoning: ReasoningReplay;
      reloadCause?: ReloadCause;
    },
  ): Generator<AgentEvent> {
    const { state } = o;
    // Only the model's own answered step takes the outcomes; a cut-off request leaves them for its retry.
    const extended = this.recorder.record(
      req.messages,
      req.tools ?? [],
      stats,
      m,
      state.byName,
      o.step,
      o.stepThink,
      undefined,
      state.outcomes.splice(0),
      o.reloadCause,
    );
    // Some templates render the conversation differently per think flag, so switching it per step re-reads
    // everything. Only a request that extended the previous one on the same model, whose cache the server
    // would otherwise have reused, can show that.
    const notice =
      extended &&
      state.lastThink !== undefined &&
      o.stepThink !== state.lastThink &&
      !stats.metrics.reloaded &&
      observeThinkToggle(this.model, {
        evaluated: stats.metrics.evaluatedTokens,
        promptTokens: stats.metrics.promptTokens,
        prevPromptTokens: extended.promptTokens,
      });
    if (notice) {
      this.toggleUnsafe.add(this.model);
      yield { type: 'notice', text: notice, tone: 'info' };
    }
    state.lastThink = o.stepThink;
    // evalTokens includes thinking; it stays in the context only when reasoning is replayed.
    const { thinking } = m;
    const thinkTokens =
      thinking && o.reasoning === 'drop' ? stats.metrics.reasoningTokens || Math.round(thinking.length / 4) : 0;
    this.lastPromptTokens = stats.promptTokens + Math.max(0, stats.evalTokens - thinkTokens);
    // Stored byte-exact, reasoning included; buildRequest decides what is sent back. `at` is when the reply was
    // complete, for the transcript a client draws; it is never sent back.
    const stored: StoredMessage = { ...canonicalMessage(m, 'preserve'), at: Date.now() };
    this.messages.push(stored);
    yield { type: 'assistant', message: m, stats };
  }

  /**
   * The model answered without tool calls. The turn is done unless something sends it back for another step: an empty
   * reply (retried once on the heavy model), a plan written as text in plan mode, a failing automatic check after
   * edits, or a Stop hook. 'again' means the next step's request is set up.
   */
  private async *finishStep(
    assistant: Message | undefined,
    state: TurnState,
    opts: TurnOptions,
  ): AsyncGenerator<AgentEvent, 'again' | 'done'> {
    // An empty reply is a failure mode of small models: it is retried once on the heavy model. Otherwise (no heavy
    // model, or the heavy model also replied empty) the empty message is dropped and the user is told why the turn ended.
    if (!assistant?.content.trim()) {
      this.messages.pop();
      if (!state.escalated) {
        state.strikes = Math.max(state.strikes, this.escalateAfter - 1);
        const before = this.model;
        this.strike(state, 'gave an empty reply');
        yield* this.handOver(state, opts.signal);
        if (this.model !== before) {
          this.nextStep = 'retry';
          return 'again';
        }
      }
      if (!opts.signal.aborted) yield { type: 'notice', text: await this.emptyReplyNotice(), ends: true };
    }
    if (this.ephemeral || opts.signal.aborted) return 'done';
    // Small models often write the plan as text instead of calling exit_plan: offer it for approval anyway. Only a
    // numbered list counts: an answer with bullet points is not a plan.
    if (this.planMode && assistant && numberedSteps(assistant.content).length >= 2) {
      const r = yield* this.approvePlan(assistant.content, opts.approve);
      if (r.outcome === 'rejected') return 'done';
      this.messages.push({
        role: 'user',
        content:
          r.outcome === 'feedback'
            ? `[plan feedback] Change the plan: ${r.feedback}`
            : `[plan approved${this.auto ? ', auto mode on' : ''}] Implement the plan now, step by step, marking progress with the plan tool. Verify the result when done.`,
      });
      this.nextStep = 'user';
      return 'again';
    }
    // A reply that announces its next step hasn't finished, so it goes back before any finish check runs on it.
    if (this.continueApplies(state, assistant)) {
      state.announceNudges++;
      yield { type: 'notice', text: "Continue: the reply said what it would do next but didn't do it", tone: 'info' };
      this.messages.push({ role: 'user', content: CONTINUE_MESSAGE });
      this.nextStep = 'continue';
      return 'again';
    }
    // Verify first, then the finish gate: the gate only asks once verify passes (no point reviewing code that doesn't
    // build), and any fix the gate leads to marks the turn edited again, so the next finish runs verify on it.
    const verified = yield* this.verifyEdits(state, opts);
    if (verified !== 'passed') return verified;
    if (this.finishGateApplies(state)) {
      state.finishChecked = true;
      yield { type: 'notice', text: 'Finish check: asked the model to check its work against the task', tone: 'info' };
      this.messages.push({ role: 'user', content: FINISH_CHECK_MESSAGE });
      this.nextStep = 'finish_check';
      return 'again';
    }
    // After the finish gate: running the app is worth more once the code has been checked against the task.
    if (this.tryItApplies(state)) {
      state.triedIt = true;
      yield { type: 'notice', text: 'Try it: asked the model to run what it built and use it', tone: 'info' };
      const tools = { screen: state.byName.has(SCREEN_TOOL), browser: browserTools(state.byName.keys()) };
      this.messages.push({ role: 'user', content: tryItMessage(tools) });
      this.nextStep = 'try_it';
      return 'again';
    }
    const h = state.stopBlocks < 3 && (await this.runHook('Stop', opts.signal, { result: assistant?.content }));
    if (!h) return 'done';
    for (const w of h.warnings) yield { type: 'notice', text: w };
    if (!h.block) return 'done';
    state.stopBlocks++;
    yield { type: 'notice', text: `Stop hook: ${h.block.split('\n')[0]}` };
    this.messages.push({ role: 'user', content: `[Stop hook] Before finishing: ${h.block}` });
    this.nextStep = 'user';
    return 'again';
  }

  /**
   * Whether the continue nudge sends this reply back: on, code mode outside plan mode (where "Let me look at…" ends a
   * plan the user is about to read), fewer than two nudges, an announced step.
   */
  private continueApplies(state: TurnState, assistant: Message | undefined): boolean {
    const on = this.settings.checks.continueOnAnnounce && this.mode === 'code' && !this.planMode;
    if (!on || state.announceNudges >= 2) return false;
    return announcesNextStep(assistant?.content ?? '');
  }

  /** Whether the finish gate sends this turn back: on, code mode, files edited this turn, not yet fired this turn. */
  private finishGateApplies(state: TurnState): boolean {
    return !!this.settings.checks.finishGate && this.mode === 'code' && state.edited && !state.finishChecked;
  }

  /** Whether the try-it nudge sends this turn back: on, code mode outside plan mode, UI files edited, once a turn. */
  private tryItApplies(state: TurnState): boolean {
    const on = this.settings.checks.tryIt && this.mode === 'code' && !this.planMode;
    return !!on && state.uiEdited && !state.triedIt;
  }

  /**
   * Automatic check: a turn that changed files must pass `verify` (or, in code mode, the build command quail detected)
   * before it can finish. A failure goes back to the model as a harness message ('again'), up to checks.maxRounds.
   */
  private async *verifyEdits(
    state: TurnState,
    opts: TurnOptions,
  ): AsyncGenerator<AgentEvent, 'passed' | 'again' | 'done'> {
    let verify = this.mode === 'code' ? this.settings.checks.verify : '';
    let detected = false;
    if (!verify && this.mode === 'code' && this.turn.edited && !this.ephemeral) {
      verify = autoVerify(this.cwd, this.settings.checks.auto ?? 'build');
      detected = !!verify;
      const allowed =
        detected &&
        (await this.autoChecks.allow(verify, {
          cwd: this.cwd,
          approval: (args) => this.needsApproval(runCommandTool, args, 'exec'),
          approve: opts.approve,
          allowForProject: (rule) => this.allowForProject(rule),
        }));
      if (detected && !allowed) verify = '';
    }
    if (!verify || !this.turn.edited || state.verifyRounds >= this.settings.checks.maxRounds) return 'passed';
    this.turn.edited = false;
    const run = this.policy.checkRun(
      verify,
      detected ? this.autoChecks.sandboxed(verify, this.config.sandbox) : this.sandboxesProjectCommands(),
    );
    if (run.skip) {
      yield { type: 'notice', text: run.skip };
      return 'passed';
    }
    const r = yield* runVerify(verify, {
      config: this.config,
      cwd: this.cwd,
      signal: opts.signal,
      sandbox: run.sandbox,
      offline: run.offline,
    });
    if (opts.signal.aborted) return 'done';
    if (r.ok) return 'passed';
    state.verifyRounds++;
    this.messages.push({ role: 'user', content: r.message });
    this.nextStep = 'check';
    return 'again';
  }

  /**
   * The notice for a turn that ran out of steps. "Say continue" only works in a chat, where a person can answer; a
   * headless run has no one to say it, so it is told which setting lets the run take more steps.
   */
  private stepLimitNotice(opts: TurnOptions): string {
    const limit = this.config.maxSteps;
    if (opts.interactive) return `Reached the step limit (${limit}). Say "continue" to keep going.`;
    return `Reached the step limit (${limit}). Raise maxSteps in config.toml to let a run take more steps.`;
  }

  /**
   * The notice for an empty reply that ended the turn without a retry on another model. It names the setting or
   * command that would change that, because the turn would otherwise just stop.
   */
  private async emptyReplyNotice(): Promise<string> {
    const heavy = this.config.models.heavy;
    const again = `${this.model} sent an empty reply. Send your message again, or try another model with /model.`;
    if (!heavy) return `${again} Set models.heavy to let quail retry on a bigger model.`;
    if (heavy === this.model) return again;
    const remote = remoteModel(heavy);
    if (remote && missingKey(remote))
      return `${this.model} sent an empty reply, and the heavy model ${heavy} needs an API key, which isn't set, so quail couldn't retry on it. Run quail setup ${remote.provider}, or send your message again.`;
    if (remote) return again;
    const installed = await listModels(this.config.host).then(
      (ms) => ms.some((m) => m.name === heavy),
      () => false,
    );
    if (installed) return again;
    return `${this.model} sent an empty reply, and the heavy model ${heavy} isn't installed, so quail couldn't retry on it. Run ollama pull ${heavy}, or send your message again.`;
  }

  /**
   * Count a failure towards escalation. Enough of them in a row mark the turn for the heavy model; handOver moves it
   * once the step is done.
   */
  private strike(state: TurnState, reason: string) {
    if (state.strike(this.escalateAfter)) state.pendingEscalation = reason;
  }

  /**
   * Hand the turn to the heavy model if a strike asked for it. Runs only between steps, once every tool call of the
   * step has its result: the summary made to fit the heavy model's window is a continuation of the history, and a
   * strict OpenAI-style server rejects one that ends on an unanswered tool call.
   */
  private async *handOver(state: TurnState, signal?: AbortSignal): AsyncGenerator<AgentEvent> {
    const reason = state.pendingEscalation;
    state.pendingEscalation = undefined;
    if (reason === undefined) return;
    const heavy = this.config.models.heavy;
    if (!heavy || this.model === heavy) return;
    // Refused already this turn and the history hasn't shrunk since: don't ask for another summary.
    if (state.refusedHandover !== undefined && this.promptEstimate(heavy) >= state.refusedHandover) return;
    const remote = remoteModel(heavy);
    const installed = remote
      ? !missingKey(remote)
      : await listModels(this.config.host).then(
          (ms) => ms.some((m) => m.name === heavy),
          () => false,
        );
    if (!installed) return;
    if (!(yield* this.makeRoomOn(heavy, signal))) {
      state.refusedHandover = this.promptEstimate(heavy);
      state.strikes = 0; // try again only after as many fresh failures, not on every one
      return;
    }
    state.escalated = true;
    const from = this.model;
    await makeRoomFor(this.config.host, heavy); // free the GPU before loading the big model
    this.model = heavy;
    yield { type: 'escalated', from, to: heavy, reason };
  }

  /**
   * Make the conversation fit `model`'s window before the turn moves to it; false when it can't. The heavy model
   * often has a much smaller num_ctx (gpt-oss:20b 32768 against 131072 for the small default), and a history handed
   * over whole was silently truncated by Ollama (32K-token prompts measured, no cache reuse) and then failed to
   * compact there. So the summary is made on the current model, whose window holds the whole history and whose cache
   * is warm, sized for the target model's budget. Only messages change; the frozen prefix stays as it is.
   */
  private async *makeRoomOn(model: string, signal?: AbortSignal): AsyncGenerator<AgentEvent, boolean> {
    if (this.fitsModel(model)) return true;
    yield { type: 'compacting' };
    yield* this.compactAutomatically(signal, this.budgetFor(model));
    if (this.fitsModel(model)) return true;
    if (this.trimToolOutput(1)) yield { type: 'notice', text: 'Context nearly full — dropped older tool output' };
    if (this.fitsModel(model)) return true;
    yield {
      type: 'notice',
      text: `Didn't hand this turn to ${model}: the conversation is bigger than its context (num_ctx ${numCtx(this.config, model)}). Raise [context] for it or /compact.`,
    };
    return false;
  }

  /**
   * Run one step's tool calls in order. 'stop' ends the turn: the user said no, or cancelled. `cutOffAt` is the token
   * limit when the reply ran out of tokens, in which case its last call is the one that was cut off.
   */
  private async *runToolCalls(
    calls: ToolCall[],
    state: TurnState,
    opts: TurnOptions,
    cutOffAt?: number,
  ): AsyncGenerator<AgentEvent, 'stop' | undefined> {
    state.stepFailed = false;
    const runnable = cutOffAt === undefined ? calls : calls.slice(0, -1);
    for (const call of runnable) if ((yield* this.runToolCall(call, state, opts)) === 'stop') return 'stop';
    if (cutOffAt !== undefined) yield* this.cutOffCall(calls[calls.length - 1], cutOffAt, state);
    yield* this.handOver(state, opts.signal);
  }

  /**
   * The last call of a reply that hit its token limit mid-arguments. Its arguments never finished, so they are not
   * parsed (the backend hands over `{}`), and running it would fail with "path is required", which is wrong and sends
   * the model back to the same long call. Instead it gets a result that says it was cut off, so the model writes the
   * content in parts, and the human is told which setting raises the limit.
   */
  private *cutOffCall(call: ToolCall, limit: number, state: TurnState): Generator<AgentEvent> {
    const name = call.function.name;
    const answer = new CallAnswer(
      randomUUID(),
      name,
      (content) => {
        this.messages.push({ role: 'tool', content: normalizeText(content), tool_name: name });
      },
      state.outcomes,
    );
    const text = `This call was cut off: your reply reached its ${limit}-token limit before the arguments were complete, so it didn't run. Write long content in smaller parts: create the file with the first part, then add the rest with edit_file.`;
    state.stepFailed = true;
    answer.outcome({ ok: false });
    answer.answer(text);
    yield answer.end({ output: text, isError: true, summary: 'cut off at the token limit' });
    yield {
      type: 'notice',
      text: `The model's reply hit the ${limit}-token limit in the middle of a ${name} call, so it wasn't run. Raise watchdog.maxTokens if this keeps happening.`,
    };
  }

  /**
   * One tool call, from the model's request to the result in history: admission (exists, parses, allowed, not a
   * repeat), exit_plan, plan mode, permissions, the PreToolUse hook, the user's approval, the run itself, checks
   * after an edit, the PostToolUse hook and the output cap.
   */
  private async *runToolCall(
    call: ToolCall,
    state: TurnState,
    opts: TurnOptions,
  ): AsyncGenerator<AgentEvent, 'stop' | undefined> {
    const admitted = admitCall(call, state.byName, this.allowedTools, state.repeats);
    // The result answers the call as the model made it (call_tool stays call_tool in history).
    const write = (content: string, images?: string[], map?: MapDisplay) => {
      // Says which quail tool ran, so a model that called bash or Read learns the real name from the result.
      const ran = 'calledAs' in admitted && admitted.calledAs ? `(ran as ${admitted.name})\n` : '';
      const message: StoredMessage = {
        role: 'tool',
        content: normalizeText(ran + content),
        tool_name: call.function.name,
      };
      if (images?.length) message.images = images;
      // Kept for the transcript of a reopened conversation; buildRequest never sends it (see StoredMessage).
      if (map) message.map = map;
      this.messages.push(message);
      // Old pictures (screenshots, 3D snapshots) leave once a few have collected (see MAX_IMAGES): on purpose, so not
      // a prefix break.
      if (images?.length && pruneImages(this.messages)) this.recorder.markRewritten();
    };
    const answer = new CallAnswer(randomUUID(), admitted.name, write, state.outcomes);
    if ('repairs' in admitted && admitted.repairs) answer.repairs = admitted.repairs;
    if ('refusal' in admitted) {
      const { refusal } = admitted;
      answer.label = 'label' in refusal.shown ? refusal.shown.label : '';
      if ('notice' in refusal.shown) {
        answer.answer(refusal.history);
        yield { type: 'notice', text: refusal.shown.notice };
        answer.outcome({ ok: false, refused: refusal.refused });
      } else yield answer.refuse(refusal.history, refusal.shown.summary, refusal.shown.output, refusal.refused);
      if (refusal.strike) this.strike(state, refusal.strike);
      else state.stepFailed = true;
      return;
    }
    const { name, tool } = admitted;
    let args = admitted.args;
    answer.label = admitted.label;
    const refuse = (output: string, summary: string) => {
      state.stepFailed = true;
      return answer.refuse(output, summary);
    };
    if (name === 'exit_plan') return yield* this.exitPlanCall(String(args.plan ?? ''), answer, refuse, opts);

    const risk = typeof tool.risk === 'function' ? tool.risk(args as never, this.ctx(opts.signal)) : tool.risk;
    answer.risk = risk;
    const label = answer.label;
    if (this.planMode && (!this.visibleTools().some((t) => t.name === name) || risk === 'write' || risk === 'exec')) {
      yield refuse(
        `Plan mode is read-only: ${name} ${label} was not run. Investigate with read-only tools, then call exit_plan with your plan.`,
        'plan mode: read-only',
      );
      return;
    }
    const taint = this.policy.callEgress(tool, args);
    let need = this.needsApproval(tool, args, risk, taint, this.textCalls.has(call));
    const outside = risk === 'exec' && this.runsOutsideSandbox(name, args);
    // An unsandboxed command has the network: after a taint it asks, as any exec call does where nothing cuts it off.
    if (outside && taint && !need.ask && !need.deny) need = { ask: true, reason: egressReason(taint) };
    if (need.deny) {
      yield refuse(
        `Blocked: ${name} ${label} is not allowed by ${need.deny}. Don't retry it; find another way or ask the user.`,
        'blocked by permissions',
      );
      return;
    }
    const pre = await this.runHook('PreToolUse', opts.signal, { tool: name, args });
    if (pre) {
      for (const w of pre.warnings) yield { type: 'notice', text: w };
      if (pre.block) {
        yield refuse(`A hook blocked this ${name} call: ${pre.block}`, 'blocked by hook');
        return;
      }
    }
    // Esc while the hook ran: the hook was killed, so it couldn't block, and the call must not go ahead.
    if (opts.signal.aborted) {
      yield answer.refuse(INTERRUPTED_BEFORE_RUN, 'interrupted');
      return 'stop';
    }
    let editedNote = '';
    if (need.ask) {
      const asked = await this.askToRun(tool, args, risk, need, answer.label, opts);
      if ('declined' in asked) {
        const feedback =
          typeof asked.declined === 'object' && 'feedback' in asked.declined ? asked.declined.feedback : undefined;
        state.stepFailed = true;
        yield answer.refuse(declinedResult(name, feedback), 'declined', 'declined');
        if (asked.declined === 'no') return 'stop'; // hand control back to the user
        return;
      }
      if (asked.edit) {
        args = asked.edit.args;
        answer.label = tool.label?.(args as never) ?? answer.label;
        editedNote = asked.edit.note;
      }
    }
    // Esc while the approval was open: the call must not run after the user asked to stop.
    if (opts.signal.aborted) {
      yield answer.refuse(INTERRUPTED_BEFORE_RUN, 'interrupted');
      return 'stop';
    }

    // What this call changes on disk is quail's; anything else changed during the turn is the user's, and /rewind
    // asks before overwriting it (#105). The bracket closes after the edit checks and hooks, which may format files.
    const changesFiles = risk === 'write' || risk === 'exec' || name === 'task';
    // A file the project ignores is in no snapshot; one quail's file tools write joins them, so /rewind covers it (#49).
    // Either way the file about to be replaced is noted, so that no rewind deletes it (#222).
    if (WRITE_TOOLS.has(name) && typeof args.path === 'string') {
      const file = targetPath(this.cwd, args.path);
      await this.checkpoints?.adoptIgnored(file);
      await this.parentCheckpoints?.noteReplaced(file);
    }
    const mark = changesFiles ? await this.checkpoints?.beginTool() : undefined;
    let started = 0;
    let result: ToolResult;
    let outcome: ReturnType<typeof answer.outcome>;
    let stopAfter = false;
    try {
      yield answer.start();
      started = Date.now();
      const ctx: ToolContext = {
        ...this.ctx(opts.signal, approvedPathFor(name, args, this.cwd, need.ask)),
        // Commands that ran without a human looking at them are sandboxed.
        sandbox: risk === 'exec' && !need.ask && this.config.sandbox && !outside,
        // After a taint, the sandbox also cuts the network off (the call's own read counts: `cat ../x > y`).
        offline: this.policy.offline(taint),
        spawnAgent: (agent, task, signal, progress) =>
          this.runAgent(agent, task, signal, progress, opts.approve, opts.interactive),
      };
      result = yield* runWithProgress(
        (progress) => tool.run(args as never, { ...ctx, progress }),
        answer.id,
        opts.signal,
      );
      if (result.sandboxBlocked && ctx.sandbox && !opts.signal.aborted) {
        const r = yield* this.offerUnsandboxed(tool, args, risk, result, { ctx, taint, answerId: answer.id, opts });
        result = r.result;
        stopAfter = r.stop;
      }
      this.egress.note(callTaint(name, args, this.policy.taintContext(tool)));
      if (!result.isError) this.egress.note(outputTaint(name, result.output, this.cwd));
      if (!result.isError) this.egress.wrote(name, args, this.cwd);
      state.repeats.ran(
        name,
        admitted.args,
        !result.isError && (risk === 'write' || risk === 'exec'),
        tool.rereads?.(args) ?? false,
      );
      // Classified before checks, hooks and the output cap add to the text (the cap can cut run_command's exit line).
      outcome = answer.outcome({ ok: !result.isError, output: result.output, summary: result.summary });
      if (WRITE_TOOLS.has(name) && !result.isError) {
        this.turn.edited = true;
        state.edited = true;
        // Project-relative, so a `tests` folder above the project doesn't make every file in it look like a test.
        if (typeof args.path === 'string' && isUiPath(relative(this.cwd, resolve(this.cwd, args.path))))
          state.uiEdited = true;
        const fed = await editFeedback(result, {
          config: this.config,
          cwd: this.cwd,
          mode: this.mode,
          checks: this.settings.checks,
          path: args.path,
          signal: opts.signal,
          ...this.policy.checkRun(this.settings.checks.afterEdit ?? '', this.sandboxesProjectCommands()),
        });
        if (fed.notice) yield { type: 'notice', text: fed.notice };
        result = fed.result;
      }
      // A subagent's edits get the same automatic check as the parent's own.
      if (result.edited) {
        this.turn.edited = true;
        state.edited = true;
      }
      const post =
        !opts.signal.aborted &&
        (await this.runHook('PostToolUse', opts.signal, {
          tool: name,
          args,
          result: result.output,
          isError: result.isError,
        }));
      if (post) {
        for (const w of post.warnings) yield { type: 'notice', text: w };
        if (post.block) result = { ...result, output: `${result.output}\n\n[hook feedback]\n${post.block}` };
      }
    } finally {
      // An interrupt can end the call by throwing (a subagent's aborted request does): what it changed so far is
      // still quail's, or /rewind would ask about the subagent's files as if someone else had changed them.
      if (WRITE_TOOLS.has(name) && typeof args.path === 'string') {
        const file = targetPath(this.cwd, args.path);
        await this.checkpoints?.noteWritten(file);
        await this.parentCheckpoints?.noteWritten(file);
      }
      if (changesFiles) await this.checkpoints?.endTool(mark);
    }
    // Every tool result has a token cap; the full output goes to a scratch file the model can read.
    const capped = capOutput(result.output, {
      tool: name,
      maxTokens: tool.maxOutputTokens ?? this.config.tools.maxOutputTokens,
      model: this.model,
      scratchDir: join(scratchRoot(), this.id),
      hint: tool.outputHint,
    });
    if (capped.capped)
      result = { ...result, output: capped.text, summary: `${result.summary ?? 'done'} · long output saved` };
    const stuck =
      this.settings.checks.stuckNudge &&
      state.stuck.observe({
        ...outcome,
        path: projectPath(this.cwd, args.path),
        command: typeof args.command === 'string' ? args.command : undefined,
        background: !!args.background,
      });
    if (stuck) {
      outcome.stuckNudge = true;
      result = { ...result, output: `${result.output}\n\n${stuckNote(stuck)}` };
    }
    // A failed call has no places to show, whatever it attached.
    if (result.isError && result.map) result = { ...result, map: undefined };
    answer.answer(editedNote + result.output, result.images, result.map);
    // The transcript shows the text; the image went to the model only.
    yield answer.end(result.images ? { ...result, images: undefined } : result, Date.now() - started);
    if (name === 'plan' && !result.isError) yield { type: 'plan', steps: this.plan };
    if (opts.signal.aborted || stopAfter) return 'stop';
    if (result.isError) this.strike(state, name === 'run_command' ? 'commands kept failing' : `${name} kept failing`);
  }

  /** The user said to run commands like this one outside the sandbox this session (see `unsandboxed`). */
  private runsOutsideSandbox(name: string, args: Record<string, unknown>): boolean {
    if (name !== 'run_command' || typeof args.command !== 'string' || args.background) return false;
    const command = args.command;
    if (!this.unsandboxed.length || pathRunsFromWritable(this.cwd)) return false;
    return this.unsandboxed.some((prefix) => matchesRerunPrefix(command, prefix));
  }

  /**
   * The sandbox blocked an auto-run command: ask the user (not the model) whether to run it again outside the sandbox,
   * as Claude Code does. Yes reruns the same call unsandboxed and the model gets only the rerun's result; "don't ask
   * again" also remembers the command's prefix. No keeps the first result and its hint. The call already passed the
   * deny rules and the PreToolUse hooks; after a taint this dialog is the network guard's ask too (it names the
   * reason, and offers no "don't ask again"). Without a person to ask, the hint stands (fail closed).
   *
   * A command with side effects was blocked partway: whatever it did before the denied write stays done, and the rerun
   * starts it from the beginning. That is inherent in rerunning, and the same in Claude Code.
   */
  private async *offerUnsandboxed(
    tool: ToolDef,
    args: Record<string, unknown>,
    risk: Risk,
    first: ToolResult,
    o: { ctx: ToolContext; taint?: string; answerId: string; opts: TurnOptions },
  ): AsyncGenerator<AgentEvent, { result: ToolResult; stop: boolean }> {
    if (!o.opts.interactive) return { result: first, stop: false };
    const command = String(args.command ?? '');
    const network = o.taint ? egressReason(o.taint) : undefined;
    // No "don't ask again" after a taint, or while a bare program name could resolve to a file the model wrote.
    const prefix = network || pathRunsFromWritable(this.cwd) ? undefined : rerunPrefix(command);
    const answer = await o.opts.approve({
      tool,
      label: tool.label?.(args as never) ?? command,
      args,
      risk,
      // A reason makes any approver that can't show this dialog say no.
      reason: network ?? 'it would run outside the sandbox',
      sandboxBlocked: { ...first.sandboxBlocked, prefix: prefix?.join(' '), network },
    });
    if (answer === 'always' && prefix) this.unsandboxed.push(prefix);
    if (answer !== 'yes' && answer !== 'always') {
      const fb = typeof answer === 'object' && 'feedback' in answer ? ` The user said: ${answer.feedback}` : '';
      const output = `${first.output}${RERUN_DECLINED}${fb}`;
      const result = { ...first, output, isError: true, summary: 'blocked by the sandbox · declined' };
      return { result, stop: answer === 'no' };
    }
    const again = yield* runWithProgress(
      (progress) => tool.run(args as never, { ...o.ctx, sandbox: false, offline: undefined, progress }),
      o.answerId,
      o.opts.signal,
    );
    const summary = `${again.summary ?? 'done'} · outside the sandbox`;
    return { result: { ...again, output: `${RERUN_NOTE}\n${again.output}`, summary }, stop: false };
  }

  /**
   * Ask the user about a call. 'always' and 'project' also remember the answer; an edited call comes back with its
   * new arguments and a note telling the model what actually ran.
   */
  private async askToRun(
    tool: ToolDef,
    args: Record<string, unknown>,
    risk: Risk,
    need: Approval,
    label: string,
    opts: TurnOptions,
  ): Promise<{ declined: ApprovalAnswer } | { edit?: { args: Record<string, unknown>; note: string } }> {
    const preview = await tool.preview?.(args as never, this.ctx(opts.signal)).catch(() => undefined);
    const rule = need.reason ? undefined : suggestRule(tool.name, args, this.cwd);
    const answer = await opts.approve({ tool, label, args, risk, preview, reason: need.reason, rule });
    if (answer === 'always') this.allowForSession(tool.name, rule);
    if (answer === 'project' && rule) this.allowForProject(rule);
    if (typeof answer === 'object' && 'edit' in answer) {
      // The user changed the call before approving it: run theirs.
      const edited = parseArgs(tool, { ...args, ...answer.edit });
      if (!edited.ok) return {};
      return {
        edit: {
          args: edited.args,
          note: `[The user edited this call before running it: ${JSON.stringify(answer.edit)}]\n`,
        },
      };
    }
    if (answer === 'no' || typeof answer === 'object') return { declined: answer };
    return {};
  }

  /** exit_plan: show the plan for approval, and tell the model what the user decided. */
  private async *exitPlanCall(
    plan: string,
    answer: CallAnswer,
    refuse: (output: string, summary: string) => AgentEvent,
    opts: TurnOptions,
  ): AsyncGenerator<AgentEvent, 'stop' | undefined> {
    if (!this.planMode) {
      const out = 'The plan is already approved — go ahead and do the work.';
      answer.answer(out);
      yield answer.end({ output: out, hidden: true });
      answer.outcome({ ok: true });
      return;
    }
    const r = yield* this.approvePlan(plan, opts.approve);
    if (r.outcome === 'rejected') {
      yield refuse('The user rejected the plan. Wait for their instructions.', 'plan rejected');
      return 'stop';
    }
    if (r.outcome === 'feedback') {
      yield refuse(
        `The user wants changes to the plan: ${r.feedback}\nKeep investigating if needed, then call exit_plan again with the revised plan.`,
        'changes requested',
      );
      return;
    }
    const out = `The user approved the plan${this.auto ? ' and turned on auto mode' : ''}. Implement it now, step by step${this.plan.length ? ', marking progress with the plan tool' : ''}. Verify the result when done.`;
    answer.answer(out);
    answer.label = 'plan';
    yield answer.end({ output: out, summary: 'approved', display: plan });
    answer.outcome({ ok: true });
  }

  /** Run this project's hooks for one event; undefined when it has none, so nothing is spawned. */
  private async runHook(
    event: HookEvent,
    signal: AbortSignal,
    payload: Omit<Parameters<typeof runHooks>[2], 'cwd' | 'sessionId' | 'signal' | 'sandbox'>,
  ): Promise<Awaited<ReturnType<typeof runHooks>> | undefined> {
    if (!this.settings.hooks.some((h) => h.event === event)) return undefined;
    return runHooks(this.settings.hooks, event, {
      cwd: this.cwd,
      sessionId: this.id,
      ...payload,
      signal,
      sandbox: this.sandboxesProjectCommands(),
      offline: this.policy.offline(),
    });
  }

  /**
   * Run the UserPromptSubmit hooks for a message. A turn does this itself; a front end calls it ahead of a turn
   * when it must know the message will be accepted before it does something it cannot take back (/retry and /edit
   * cut the conversation first), and passes the answer to run() as `hooked`.
   */
  async promptHook(input: string, signal: AbortSignal = new AbortController().signal): Promise<PromptHook> {
    if (this.ephemeral) return { outcome: undefined };
    return { outcome: await this.runHook('UserPromptSubmit', signal, { prompt: input }) };
  }

  /**
   * Whether hooks and configured checks (`afterEdit`, `verify`) run in the sandbox: in auto mode with it on and
   * available, nobody looks at what they do on each run, so they get the same profile as an unasked run_command.
   */
  private sandboxesProjectCommands(): boolean {
    return this.auto && this.config.sandbox && canSandbox;
  }

  /**
   * Remember a "don't ask again this session" answer. For run_command that is the command pattern its label named,
   * the rule the project answer offers (`run_command(npm test*)`), so a later `rm -rf x` still asks; a command with
   * no rule offers no such answer, and one that arrives anyway remembers nothing. Any other tool's covers the tool.
   */
  private allowForSession(tool: string, rule: string | undefined) {
    if (tool !== 'run_command') this.allowed.add(tool);
    else if (rule) this.allowed.add(rule);
  }

  /** Save an "always allow" rule for this project, and apply it to this session right away. */
  private allowForProject(rule: string) {
    saveRule(this.settings.key, rule);
    this.settings.rules.allow.push(rule);
  }

  private repairDanglingCalls() {
    for (let i = this.messages.length - 1; i >= 0; i--) {
      const m = this.messages[i];
      if (m.role === 'assistant' && m.tool_calls?.length) {
        const results = this.messages.slice(i + 1).filter((x) => x.role === 'tool').length;
        for (let k = results; k < m.tool_calls.length; k++)
          this.messages.push({
            role: 'tool',
            content: INTERRUPTED_BY_USER,
            tool_name: m.tool_calls[k].function.name,
          });
        return;
      }
      if (m.role === 'user') return;
    }
  }
}
