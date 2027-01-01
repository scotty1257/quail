import { randomUUID } from 'node:crypto';
import { join, relative, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { ToolCall } from 'ollama';
import type { Actions, Answered, Proposed } from '../autonomy/actions';
import type { BackgroundHost } from '../autonomy/background';
import { hasSameFiles } from '../autonomy/digest';
import type { EffectShown } from '../autonomy/effect';
import { join as joined, type Label, UNLABELLED } from '../autonomy/label';
import { type Config, type HookEvent, type Mode, sharedKinds } from '../config';
import { keptCard } from '../interaction/card';
import { questionResult, readQuestion } from '../interaction/question';
import { NOT_ALLOWED_IN_BACKGROUND, NOT_ALLOWED_UNATTENDED, UNUSABLE_EDIT } from '../interaction/refusals';
import { keptFrom } from '../llm/client';
import { serverOf } from '../llm/providers';
import { keptBack, leftOutFor } from '../llm/share';
import { moneyScratchDir } from '../paths';
import { inOneLook, realTarget, resolvePath } from '../pathutil';
import { pathRunsFromWritable } from '../sandbox';
import { type runHooks, type Settings, suggestRule } from '../settings';
import { ASK_USER } from '../tools/ask';
import { fileAskedAbout, targetPath } from '../tools/edit';
import { Openable } from '../tools/openable';
import { capOutput, capSummarised, scratchRoot } from '../tools/output';
import {
  type AskedAbout,
  type PlanStep,
  type Risk,
  type ToolContext,
  type ToolDef,
  type ToolResult,
  traitsOf,
} from '../tools/registry';
import { changeAttempt, guardedAttempt, guardedUses, unclearAttempt } from '../tools/sandboxdenial';
import type { Reads } from '../tools/sensitive';
import { stopsUnfinished } from '../tools/shellwords';
import { commandPassed } from '../tools/testoutput';
import { WEB_SEARCH } from '../tools/web';
import type { FilePlace } from '../util/plainfile';
import { normalizeText } from '../util/text';
import { type Approval, RECOVERED_REASON } from './approval';
import {
  askForEffect,
  backgroundRefusal,
  carriedBy,
  draftOf,
  goesThroughRow,
  limitOf,
  notOfferedInBackground,
  proposalOf,
} from './background';
import { type Egress, type EgressGuard, egressReason, lookBefore, outputTaint, printedTaint, sendsOut } from './egress';
import type { EgressPolicy } from './egresspolicy';
import type { AgentEvent, ApprovalAnswer, ApprovalRequest } from './events';
import { editFeedback } from './feedback';
import type { FileHistory } from './filehistory';
import { isUiPath } from './finishnudges';
import { ANYWHERE, type LabelGuard } from './labels';
import { firstIssue } from './refused';
import type { StoredMessage } from './request';
import { matchesRerunPrefix, RERUN_DECLINED, RERUN_NOTE, rerunPrefix } from './rerun';
import { type LengthStop, type Salvaged, salvageNote, salvageNotice, stoppedAt, stopRemedy } from './salvage';
import { isShareable, pictureSharing, sharesToolPictures, sharesWith } from './sharedpicture';
import { projectPath, stuckNote } from './stuck';
import {
  admitCall,
  approvedPathFor,
  CallAnswer,
  CUT_COMMAND,
  declinedResult,
  deniedEdit,
  editedCall,
  editedNote,
  HOOK_FEEDBACK,
  hookedEdit,
  INTERRUPTED_BEFORE_RUN,
  INTERRUPTED_BY_USER,
  type Refusal,
  repeatedCall,
  runWithProgress,
  type ShownBeside,
  toolAsked,
  unusableEditResult,
} from './toolcall';
import type { TurnState } from './turnstate';
import { fileRead, needsAnswer, notOffered, unattendedRefusal } from './unattended';

/**
 * The tool-call runner: one call, from the model's request to its result in history. Session hands it each call of a
 * step (`run`), and the last call of a reply cut off at its token limit (`cutOff`). Everything it decides with comes
 * from its host, the Session, through ToolRunnerHost: the tool registry (what the session declares and allows), the
 * approval decision and the human's answer, the egress guard and its policy, file history's bracket, hooks and the
 * checks after an edit. What a tool is (its ToolTraits) it reads from the tool itself.
 */

/** What a call needs from the turn it runs in: a way to cancel it, and a human to approve it. */
export interface CallOptions {
  signal: AbortSignal;
  approve: (r: ApprovalRequest) => Promise<ApprovalAnswer>;
  /** A person answers `approve` as the turn runs; only then is a command the sandbox blocked offered a rerun. */
  interactive?: boolean;
}

/** What a call's approval lets it read (readBlocked): its own path, or each file of a call that takes several. */
export interface ApprovedReads {
  path?: string;
  /** By their real paths as the question opened (ToolContext.approvedFiles). */
  files?: readonly string[];
}

/** What the runner reads from and does through its Session. Values are read live: settings and modes change. */
export interface ToolRunnerHost {
  readonly id: string;
  readonly cwd: string;
  readonly config: Config;
  readonly mode: Mode;
  readonly model: string;
  readonly settings: Settings;
  readonly auto: boolean;
  readonly planMode: boolean;
  readonly plan: PlanStep[];
  /** A subagent's allowed tools; calls of any other tool are refused (see admitCall). */
  readonly allowedTools?: Set<string>;
  /** The owner turned web search off, though the model may still have the tool (Session.offersSearch). */
  readonly searchOff: boolean;
  /** A subagent's session: the owner doesn't see its notices. */
  readonly ephemeral: boolean;
  /** Nobody is there to answer (a scheduled run): only a call that looks something up runs (src/agent/unattended.ts). */
  readonly unattended: boolean;
  /** Set when quail started the session itself, as `unattended` then is: what a call would leave behind is proposed. */
  readonly background?: BackgroundHost;
  /** What the session can do about effects: an act that needs a row in `effects` happens there and nowhere else. */
  readonly actions: Actions;
  /** The addresses the owner gave or a search found: then, the only ones it may open. */
  readonly openable?: Openable;
  /** What the session's "don't ask again" answers cover: tools by name, and command rules. */
  readonly allowed: Set<string>;
  /** Command prefixes the user said to run outside the sandbox this session. */
  readonly unsandboxed: string[][];
  readonly egress: EgressGuard;
  readonly labels: LabelGuard;
  readonly policy: EgressPolicy;
  readonly history: FileHistory;
  /** The tools the model may call right now (plan mode hides some). */
  visibleTools(): ToolDef[];
  /** The approval decision for a call (approvalFor with the session's rules, auto mode and taint). */
  approval(tool: ToolDef, args: Record<string, unknown>, risk: Risk, egress?: Egress, recovered?: boolean): Approval;
  /** The model wrote this call as text and the parser recovered it. */
  recovered(call: ToolCall): boolean;
  /** The call's raw argument text, when it could not be read as JSON. */
  unread(call: ToolCall): string | undefined;
  /** The context tools run with; `approved` is what the user just approved this call to read. */
  ctx(signal: AbortSignal, approved?: ApprovedReads): ToolContext;
  /** Run the project's hooks for one event; undefined when it has none. */
  runHook(
    event: HookEvent,
    signal: AbortSignal,
    payload: Omit<Parameters<typeof runHooks>[2], 'cwd' | 'sessionId' | 'signal' | 'sandbox'>,
  ): Promise<Awaited<ReturnType<typeof runHooks>> | undefined>;
  /** Whether hooks and configured checks run in the sandbox. */
  sandboxesProjectCommands(): boolean;
  /** Add a message to the conversation. */
  add(message: StoredMessage): void;
  /** Drop old pictures once a few have collected (a rewrite, not a prefix break). */
  pruneImages(): void;
  /** Count a failure towards escalation; `now` asks for the heavy model at once (a stopped loop). */
  strike(state: TurnState, reason: string, now?: boolean): void;
  /** This turn changed files: the automatic check runs at its end. */
  markEdited(): void;
  /** Run a subagent (the task tool) to completion and return its report. */
  runAgent(
    name: string,
    task: string,
    signal: AbortSignal,
    progress: (t: string) => void,
    notice: (t: string) => void,
    approve: (r: ApprovalRequest) => Promise<ApprovalAnswer>,
    interactive?: boolean,
    tell?: (notice: string) => void,
  ): Promise<ToolResult>;
  /** Show a plan for approval (exit_plan). */
  approvePlan(
    plan: string,
    approve: (r: ApprovalRequest) => Promise<ApprovalAnswer>,
  ): AsyncGenerator<AgentEvent, { outcome: 'approved' | 'rejected' | 'feedback'; feedback?: string }>;
  /** Save an "always allow" rule for this project, and apply it to this session right away. */
  allowForProject(rule: string): void;
}

/** A call as quail's own rules see it (ToolRunner.judge). */
interface Judged {
  risk: Risk;
  /** What the call is judged under (EgressPolicy.callEgress): what it could send out, when it sends anything. */
  egress: Egress | undefined;
  /** What the call reads (EgressPolicy.readsOfCall), for the guard to note once it runs. */
  reads: Reads;
  need: Approval;
}

export class ToolRunner {
  constructor(private host: ToolRunnerHost) {}

  /**
   * The last call of a reply that stopped for length mid-arguments (`stop`: the cap or the context window). Its arguments never finished, so they are not
   * parsed (the backend hands over `{}`), and running it would fail with "path is required", which is wrong and sends
   * the model back to the same long call. Instead it gets a result that says it was cut off, so the model writes the
   * content in parts, and the human is told what keeps it from happening again.
   */
  *cutOff(call: ToolCall, stop: LengthStop, state: TurnState): Generator<AgentEvent> {
    const name = call.function.name;
    const answer = new CallAnswer(
      randomUUID(),
      name,
      (content) => {
        this.host.add({ role: 'tool', content: normalizeText(content), tool_name: name, failed: true });
      },
      state.outcomes,
    );
    const rest = name === 'write_file' ? 'write_file and append: true' : 'edit_file';
    const reached = stop.by === 'cap' ? `reached its ${stop.tokens}-token limit` : stoppedAt(stop);
    const text = `This call was cut off: your reply ${reached} before the arguments were complete, so it didn't run. Write long content in smaller parts: create the file with the first part, then add the rest with ${rest}.`;
    state.stepFailed = true;
    answer.outcome({ ok: false });
    answer.answer(text);
    const why = 'cut off at the token limit';
    state.refused.add({ tool: name, told: text, why });
    yield answer.end({ output: text, isError: true, summary: why });
    yield {
      type: 'notice',
      text: `The model's reply ${stoppedAt(stop)} in the middle of a ${name} call, so it wasn't run. ${stopRemedy(stop)}`,
    };
  }

  /**
   * One tool call, from the model's request to the result in history: admission (exists, parses, allowed, not a
   * repeat), exit_plan and ask_user, plan mode, permissions, the PreToolUse hook, the user's approval, the run
   * itself, checks after an edit, the PostToolUse hook and the output cap. In a session quail started itself a call
   * that would leave something behind ends before the approval: it is proposed (background.ts). `salvaged` marks a
   * write_file salvaged from a reply cut off at its token limit: it runs exactly as the model's own call would, and its
   * result says where to pick up.
   */
  async *run(
    call: ToolCall,
    state: TurnState,
    opts: CallOptions,
    salvaged?: Salvaged,
  ): AsyncGenerator<AgentEvent, 'stop' | undefined> {
    if (salvaged) yield { type: 'notice', text: salvageNotice(salvaged) };
    const unread = this.host.unread(call);
    const admitted = admitCall(call, state.byName, this.host.allowedTools, state.repeats, unread);
    // The result answers the call as the model made it (call_tool stays call_tool in history).
    const write = (content: string, images?: string[], shown?: ShownBeside) => {
      // Says which quail tool ran, so a model that called bash or Read learns the real name from the result.
      const ran = 'calledAs' in admitted && admitted.calledAs ? `(ran as ${admitted.name})\n` : '';
      const message: StoredMessage = {
        role: 'tool',
        content: normalizeText(ran + content),
        tool_name: call.function.name,
      };
      if (images?.length) {
        message.images = images;
        message.takenFor = serverOf(this.host.config.host, this.host.model);
        message.takenBy = admitted.name;
        if (shown?.shareable) message.shareable = true;
      }
      // Kept for the transcript of a reopened conversation; buildRequest never sends it (see StoredMessage).
      if (shown?.map) message.map = shown.map;
      if (shown?.sources) message.sources = shown.sources;
      if (shown?.shownImages) message.shownImages = shown.shownImages;
      if (shown?.weather) message.weather = shown.weather;
      if (shown?.finance) message.finance = shown.finance;
      if (shown?.card) message.card = shown.card;
      if (shown?.failed) message.failed = true;
      // The row of what the call did for the owner, by its id and its key: a reopened conversation asks it what came of
      // it, for its Undo, and only while the id still names that row. Without its key it is kept not at all.
      if (shown?.effect !== undefined && shown.effectKey) {
        message.effect = shown.effect;
        message.effectKey = shown.effectKey;
      }
      this.host.add(message);
      // Old pictures (screenshots, 3D snapshots) leave once a few have collected (see MAX_IMAGES): on purpose, a
      // rewrite, so not a prefix break.
      if (images?.length) this.host.pruneImages();
    };
    const answer = new CallAnswer(randomUUID(), admitted.name, write, state.outcomes);
    const isText = this.host.recovered(call);
    if ('repairs' in admitted && admitted.repairs) answer.repairs = admitted.repairs;
    if ('refusal' in admitted) {
      if (isText) state.textNotRun(admitted.name);
      const unoffered = this.host.unattended && admitted.refusal.refused === 'unknown_tool';
      const outOfPlace = this.host.background ? notOfferedInBackground : notOffered;
      const refusal = (unoffered && outOfPlace(admitted.name)) || admitted.refusal;
      yield* this.turnDown(refusal, answer, state, call.function.arguments);
      return;
    }
    const { name, tool } = admitted;
    let args = admitted.args;
    answer.label = admitted.label;
    const refuse = (output: string, summary: string) => {
      state.stepFailed = true;
      if (isText) state.textNotRun(name, answer.risk);
      return answer.refuse(output, summary);
    };
    /** Refused by quail or the project's rules, not by the owner: such steps in a row end the turn. */
    const block = (output: string, summary: string) => {
      state.refused.add({ tool: name, told: output, why: summary });
      return refuse(output, summary);
    };
    const proposal = this.proposalFor(tool, args, opts.signal);
    let proposed = proposal && !('problem' in proposal) ? proposal : undefined;
    const unfit = this.host.unattended && this.unattendedProblem(tool, args, admitted.label, !!proposal, opts.signal);
    if (unfit) {
      yield block(unfit.told, unfit.summary);
      return;
    }
    if (name === 'exit_plan') {
      // Outside plan mode the answer never changes, so the same call again and again is a loop like any other.
      if (!this.host.planMode) state.repeats.ran(name, args, false);
      return yield* this.exitPlanCall(String(args.plan ?? ''), answer, refuse, opts);
    }
    if (name === ASK_USER) return yield* this.askUserCall(tool, args, answer, state, opts);

    if (name === WEB_SEARCH && this.host.searchOff) {
      yield block(
        'Web search is off, so nothing was searched. Answer without it, and say what you could not check.',
        'web search is off',
      );
      return;
    }

    const recovered = isText || state.sentBack !== undefined;
    const judged = this.judge(tool, args, recovered, opts.signal, !!proposal && !!this.host.background);
    let { risk, egress, reads } = judged;
    answer.risk = risk;
    const label = answer.label;
    if (this.planModeStops(name, risk)) {
      yield block(
        `Plan mode is read-only: ${name} ${label} was not run. Investigate with read-only tools, then call exit_plan with your plan.`,
        'plan mode: read-only',
      );
      return;
    }
    let need = this.deniedByFiles(tool, args, proposed, judged) ?? judged.need;
    const outside = risk === 'exec' && this.runsOutsideSandbox(name, args);
    // An unsandboxed command has the network: after a secret it asks, as any exec call does where nothing cuts it off.
    const isSent = egress && (!egress.thisCall || sendsOut(tool, args, risk));
    if (outside && egress && isSent && !need.ask && !need.deny) need = { ask: true, reason: egressReason(egress) };
    if (need.deny) {
      yield block(
        `Blocked: ${name} ${label} is not allowed by ${need.deny}. Don't retry it; find another way or ask the user.`,
        'blocked by permissions',
      );
      return;
    }
    // Told after the deny rules, since it can hold what the tool looked up.
    if (proposal && 'problem' in proposal) {
      const leftOut = await this.leftOutOf(tool.brings?.(args as never), opts.signal);
      yield block(leftOut ?? proposal.problem, 'bad arguments');
      return;
    }
    if (proposed && !this.host.unattended) need = askForEffect(proposed, need, this.host.policy.outTaint(ANYWHERE));
    // what this session's own words may do
    if (need.ask && this.host.unattended && !(this.host.background && proposed)) {
      yield block(needsAnswer(name, label, need), NOT_ALLOWED_UNATTENDED);
      return;
    }
    if (isText && name === 'run_command' && stopsUnfinished(String(args.command))) {
      yield block(CUT_COMMAND, 'command cut short');
      return;
    }
    const pre = await this.host.runHook('PreToolUse', opts.signal, { tool: name, args });
    if (pre) {
      for (const w of pre.warnings) yield { type: 'notice', text: w };
      if (pre.block) {
        yield block(`A hook blocked this ${name} call: ${pre.block}`, 'blocked by hook');
        return;
      }
    }
    // Esc while the hook ran: the hook was killed, so it couldn't block, and the call must not go ahead.
    if (opts.signal.aborted) {
      yield refuse(INTERRUPTED_BEFORE_RUN, 'interrupted');
      return 'stop';
    }
    const { refused, unchecked } = await refusalOf(tool, args, this.host.ctx(opts.signal));
    if (refused && isText) state.textNotRun(name, risk);
    // What the repeat guard counts: a refused call by its answer too (see RepeatedCalls).
    const counted = refused ? { ...admitted.args, refused: refused.output } : admitted.args;
    if (refused && state.repeats.stuck(name, counted)) {
      yield* this.turnDown(repeatedCall(name), answer, state, call.function.arguments);
      return;
    }
    // run() would check again, but nobody calls it for an act that goes through its row: so the owner is asked.
    if (unchecked && proposed && !opts.signal.aborted && (this.host.background || goesThroughRow(proposed)))
      need = { ask: true, reason: need.reason ?? unchecked };
    if (this.host.background && proposed && !refused) {
      const by = { background: this.host.background, need, block, counted, signal: opts.signal };
      return yield* this.propose(proposed, { tool, args, answer, state }, by);
    }
    let editNote = '';
    let askedAbout: AskedAbout | undefined;
    let approvedFiles: readonly string[] | undefined;
    let shownSend: ToolContext['shownSend'];
    let { covers } = need;
    if (need.ask && !refused) {
      // Only what is done through its row is what its card says: any other call runs as its tool runs it.
      const shown = proposed && goesThroughRow(proposed) ? proposed.shown : undefined;
      const asked = await this.askToRun(tool, args, risk, need, answer.label, opts, shown);
      if ('declined' in asked) {
        const feedback =
          typeof asked.declined === 'object' && 'feedback' in asked.declined ? asked.declined.feedback : undefined;
        state.stepFailed = true;
        if (isText) state.textNotRun(name, risk);
        state.answered(false);
        if (proposed) this.keepTurnedDown(proposed, 'declined', answer.id);
        yield answer.refuse(declinedResult(name, feedback), 'declined', 'declined');
        if (asked.declined === 'no') return 'stop'; // hand control back to the user
        return;
      }
      // Esc while the approval was open: the call must not run after the user asked to stop.
      if (opts.signal.aborted) {
        yield refuse(INTERRUPTED_BEFORE_RUN, 'interrupted');
        return 'stop';
      }
      ({ askedAbout, approvedFiles, shownSend } = asked);
      if (asked.edit) {
        const edited = yield* this.judgeEdit(tool, args, asked.edit, proposed, opts);
        // Esc while the hooks judged it.
        if (opts.signal.aborted) {
          yield refuse(INTERRUPTED_BEFORE_RUN, 'interrupted');
          return 'stop';
        }
        if ('problem' in edited) {
          // Nothing they allowed can run, so what the model makes of it asks again.
          state.answered(false);
          const told = edited.leftOut ?? edited.problem;
          yield refuse(unusableEditResult(name, asked.edit, told, edited.stopped), UNUSABLE_EDIT);
          yield {
            type: 'notice',
            text: `Nothing was run: the ${name} call can't run as you changed it (${edited.problem}). The model was told, and goes on with the task.`,
          };
          return;
        }
        args = edited.args;
        // Unset when the change changed nothing. Otherwise the yes is to the site they wrote, and to no other.
        if (edited.judged) {
          ({ risk, egress, reads } = edited.judged);
          ({ covers } = edited.judged.need);
          if (proposed) this.keepTurnedDown(proposed, 'edited', answer.id);
          proposed = edited.proposed;
        }
        answer.risk = risk;
        answer.label = tool.label?.(args as never) ?? answer.label;
        editNote = editedNote(asked.edit);
      }
      // A read that asks for a reason of its own (a rule, a secret) says nothing of the call from the text.
      if (need.reason?.startsWith(RECOVERED_REASON)) state.answered(true);
    }

    // What this call changes on disk is quail's; anything else changed during the turn is the user's, and /rewind
    // asks before overwriting it (#105). The bracket closes after the edit checks and hooks, which may format files.
    const traits = traitsOf(tool);
    const path = traits.writesPath && typeof args.path === 'string' ? targetPath(this.host.cwd, args.path) : undefined;
    const endCall = await this.host.history.begin({
      name,
      risk,
      path,
      always: traits.measured === 'always',
      never: traits.measured === 'never',
    });
    let started = 0;
    let result: ToolResult;
    let outcome: ReturnType<typeof answer.outcome>;
    let stopAfter = false;
    let isKept = false;
    /** Whether tools' pictures were shared as the call started. */
    let sharedBefore = false;
    let pictureOf: FilePlace | undefined;
    /** Whether it read a web page where the owner may be signed in, whose picture never goes to a hosted model. */
    let readSignedIn = false;
    try {
      // Before the call starts, so that a stop during the look keeps it from running.
      const before =
        refused || this.host.egress.secret
          ? undefined
          : await lookBefore(name, args, this.host.policy.taintContext(tool));
      yield answer.start();
      // Telling a client that the call starts can be what finds it gone (`| head -1`), which stops the turn.
      if (opts.signal.aborted) {
        yield refuse(INTERRUPTED_BEFORE_RUN, 'interrupted');
        return 'stop';
      }
      started = Date.now();
      sharedBefore = sharesToolPictures(this.host.config);
      const common = this.host.ctx(opts.signal, {
        path: approvedPathFor(name, args, this.host.cwd, need.ask, tool),
        files: approvedFiles,
      });
      const ctx: ToolContext = {
        ...common,
        canSeeImages: async (of) => !!(await common.canSeeImages?.()) || this.mayShowHosted(tool, args, of),
        // Commands that ran without a human looking at them are sandboxed. So are those that only read, in every mode:
        // the program they start can be one that an earlier command planted.
        sandbox: !need.ask && this.host.config.sandbox && !outside && (risk === 'exec' || (risk === 'safe' && 'reads')),
        // After a secret or the owner's private data, the sandbox also cuts the network off, and for a call that reads
        // outside the project itself.
        offline: this.host.policy.offline(egress),
        envAtStart: before?.values[0],
        askedAbout,
        shownSend,
        approvedFor: need.ask && covers !== undefined ? { what: covers, once: !!need.once } : undefined,
        signedInRead: this.host.policy.signedInRead(),
      };
      if (!refused) this.host.policy.noteBeforeRun(tool, args, reads);
      // A refused call is never run, not even to be refused again: nobody was asked about it.
      const throughRow = !refused && proposed && goesThroughRow(proposed) ? proposed : undefined;
      result =
        refused ??
        (yield* runWithProgress(
          (progress, notice) =>
            throughRow
              ? this.actNow(throughRow, tool, args, need.ask ? 'owner' : 'rule', answer.id, opts.signal)
              : tool.run(args as never, {
                  ...ctx,
                  progress,
                  spawnAgent: (agent, task, signal, report) =>
                    this.host.runAgent(agent, task, signal, report, notice, opts.approve, opts.interactive, (why) => {
                      // Once a turn, as the subagent starts: it can run for minutes, and Stop can end it.
                      if (state.toldKept.has(why)) return;
                      state.toldKept.add(why);
                      notice(why);
                    }),
                }),
          answer.id,
          opts.signal,
        ));
      if (result.sandboxBlocked && ctx.sandbox === true && !opts.signal.aborted) {
        const r = yield* this.offerUnsandboxed(tool, args, risk, result, { ctx, egress, answerId: answer.id, opts });
        result = r.result;
        stopAfter = r.stop;
      }
      // What the call made can be a way to a secret too: a link, a copy of a folder.
      // A tool that says itself what it reads has read nothing when it was refused.
      if (!(refused && tool.readTaint)) this.host.egress.note(this.host.policy.readsOfCall(tool, args));
      // For a failed call too, whose error can hold what it had read by then.
      const brought = result.brings ?? tool.brings?.(args as never);
      // By the rule for chats in a background session too: it is they who may read what is written down.
      isKept = !!brought && keptBack(false, carriedBy(brought, false, sharedKinds(this.host.config))).length > 0;
      const leftOut = await this.leftOutOf(brought, opts.signal);
      if (leftOut !== undefined) result = throughRow ? actLeftOut(leftOut, result) : resultLeftOut(leftOut, result);
      if (this.host.unattended) this.host.egress.note(fileRead(tool, args));
      for (const site of result.signedInSites ?? []) this.host.egress.readPage(site);
      readSignedIn = !!result.signedInSites?.length;
      // The whole output, not a summary of it: the model can read the rest from the scratch file.
      const output = result.fullOutput ?? result.output;
      if (!result.isError) this.host.egress.note(outputTaint(name, output, this.host.cwd, tool));
      // A command that failed has printed too (`cat "$f"; false`).
      if (!this.host.egress.secret)
        this.host.egress.note(await printedTaint(name, output, this.host.cwd, tool, before));
      if (!result.isError) this.host.egress.wrote(name, args, this.host.cwd, tool);
      if (result.wrote || result.edited) state.repeats.edited(name, admitted.args, result.wrote);
      state.repeats.ran(
        name,
        counted,
        !result.isError && ((traits.measured !== 'never' && (risk === 'write' || risk === 'exec')) || !!result.edited),
        tool.rereads?.(args) ?? false,
        !result.isError && !!result.progressed,
        !!result.idle,
        // Only shell commands feed the same-output streak: different greps finding the same lines is normal reading.
        traits.runsCommand ? result.output : undefined,
      );
      state.repeats.safeToRepeat(name, admitted.args, !result.isError && !!tool.safeToRepeat?.(args));
      if (!result.isError && tool.changes?.(args)) state.repeats.changedOwn(name, admitted.args, result.moved);
      state.repeats.said(name, counted, result.output, {
        moved: result.moved,
        // Only quail's own tool has an exit code to go by: an MCP tool may report a failure in any words.
        passed: name === 'run_command' && !result.isError && commandPassed(String(args.command), result.output),
      });
      if (result.shows !== undefined) state.repeats.looked(name, admitted.args, result.shows, result.showsPart);
      pictureOf = result.pictureOf;
      // For the guards only.
      const forGuards = { shows: undefined, showsPart: undefined, wrote: undefined, brings: undefined };
      result = { ...result, ...forGuards, pictureOf: undefined, signedInSites: undefined };
      if (result.ownerNotice) yield { type: 'notice', text: result.ownerNotice };
      const stay = this.picturesStayNotice();
      if (stay) yield { type: 'notice', text: stay };
      result = { ...result, ownerNotice: undefined };
      // Classified before checks, hooks and the output cap add to the text (the cap can cut run_command's exit line).
      outcome = answer.outcome({ ok: !result.isError, output: result.output, summary: result.summary });
      if (traits.writesPath && !result.isError) {
        this.host.markEdited();
        state.edited = true;
        // Project-relative, so a `tests` folder above the project doesn't make every file in it look like a test.
        if (typeof args.path === 'string' && isUiPath(relative(this.host.cwd, resolve(this.host.cwd, args.path))))
          state.uiEdited = true;
        const fed = await editFeedback(result, {
          config: this.host.config,
          cwd: this.host.cwd,
          mode: this.host.mode,
          checks: this.host.settings.checks,
          path: args.path,
          signal: opts.signal,
          ...this.host.policy.checkRun(this.host.settings.checks.afterEdit ?? '', this.host.sandboxesProjectCommands()),
        });
        if (fed.notice) yield { type: 'notice', text: fed.notice };
        result = fed.result;
      }
      // What the subagent says of a call that didn't run can bring it back here.
      if (result.textHeldBack) state.sentBack = 'now';
      // A subagent's edits get the same automatic check as the parent's own.
      if (result.edited) {
        this.host.markEdited();
        state.edited = true;
      }
      const post =
        !opts.signal.aborted &&
        (await this.host.runHook('PostToolUse', opts.signal, {
          tool: name,
          args,
          result: result.output,
          isError: result.isError,
        }));
      if (post) {
        for (const w of post.warnings) yield { type: 'notice', text: w };
        if (post.block) result = { ...result, output: `${result.output}${HOOK_FEEDBACK}${post.block}` };
      }
    } catch (e) {
      // Stopped while it ran, by a request that threw: its row ends here, or it would stay running on the page and be
      // missing in the terminal. The turn stops as before, and the session writes the result (danglingResults).
      if (opts.signal.aborted)
        yield answer.end({ output: INTERRUPTED_BY_USER, isError: true, summary: 'interrupted' }, Date.now() - started);
      throw e;
    } finally {
      // An interrupt can end the call by throwing (a subagent's aborted request does): what it changed so far is
      // still quail's, or /rewind would ask about the subagent's files as if someone else had changed them.
      await endCall();
    }
    // Every tool result has a token cap; the full output goes to a scratch file the model can read. A summarised
    // result (a failing test run) saves the output it summarised, and the clients never get that copy. No label goes with
    // the file, and any chat may read it: what the owner keeps from hosted models is not written there.
    const { fullOutput, ...shown } = result;
    result = shown;
    const cap = {
      tool: name,
      maxTokens: tool.maxOutputTokens ?? this.host.config.tools.maxOutputTokens,
      model: this.host.model,
      scratchDir: isKept
        ? undefined
        : join(this.host.egress.holdsMoney ? moneyScratchDir() : scratchRoot(), this.host.id),
      hint: tool.outputHint,
    };
    const capped = fullOutput ? capSummarised(result.output, fullOutput, cap) : capOutput(result.output, cap);
    if (capped.capped)
      result = {
        ...result,
        output: capped.text,
        summary: `${result.summary ?? 'done'} · long output ${capped.file ? 'saved' : 'cut'}`,
      };
    const stuck =
      this.host.settings.checks.stuckNudge &&
      state.stuck.observe({
        ...outcome,
        path: projectPath(this.host.cwd, args.path),
        command: typeof args.command === 'string' ? args.command : undefined,
        background: !!args.background,
      });
    if (stuck) {
      outcome.stuckNudge = true;
      result = { ...result, output: `${result.output}\n\n${stuckNote(stuck)}` };
    }
    // A failed call has no places, sources, pictures, forecast or prices to show, whatever it attached. Its card stays
    // only when it says why the call failed (keptCard).
    if (result.isError)
      result = {
        ...result,
        map: undefined,
        sources: undefined,
        shownImages: undefined,
        weather: undefined,
        finance: undefined,
        card: keptCard(result.card, true),
      };
    if (salvaged) result = { ...result, output: `${result.output}\n\n${salvageNote(salvaged, !result.isError)}` };
    answer.answer(editNote + result.output, result.images, {
      map: result.map,
      sources: result.sources,
      shownImages: result.shownImages,
      weather: result.weather,
      finance: result.finance,
      card: result.card,
      effect: result.effect,
      effectKey: result.effectKey,
      failed: !!traits.writesPath && !!result.isError,
      // A picture taken while the owner's setting was off never goes, so it has to have been on all along.
      shareable:
        sharedBefore &&
        sharesToolPictures(this.host.config) &&
        !readSignedIn &&
        this.isShareable(tool, args, pictureOf),
    });
    // The transcript shows the text; the image went to the model only.
    yield answer.end(result.images ? { ...result, images: undefined } : result, Date.now() - started);
    if (traits.touchesPlan && !result.isError) yield { type: 'plan', steps: this.host.plan };
    if (opts.signal.aborted || stopAfter) return 'stop';
    // Edits that keep failing the same tests are a loop the nudge alone may not break: the heavy model takes over now.
    if (stuck) this.host.strike(state, 'kept failing the same tests after edits', true);
    else if (result.isError)
      this.strike(state, name, name === 'run_command' ? 'commands kept failing' : `${name} kept failing`);
  }

  /** Whether a picture this call takes may ever go to a hosted model. `file`: the one it is of (ToolResult.pictureOf). */
  private isShareable(
    tool: ToolDef,
    args: Record<string, unknown>,
    file: FilePlace | undefined,
    tookScreen = this.host.policy.tookScreen(),
  ): boolean {
    return isShareable(tool.name, args, this.host.policy.taintContext(tool), { file, tookScreen });
  }

  /**
   * Whether the session's model is a hosted one that may have the picture this call is about to take. One that it would
   * have had but for the picture of the screen is noted, for picturesStayNotice.
   */
  private mayShowHosted(tool: ToolDef, args: Record<string, unknown>, file: FilePlace | undefined): boolean {
    if (!sharesWith(pictureSharing(this.host.config, this.host.model))) return false;
    if (this.isShareable(tool, args, file)) return true;
    if (this.isShareable(tool, args, file, false)) this.host.egress.picturesStay ??= 'untold';
    return false;
  }

  /** What the owner is told, once a conversation, when a picture of the screen first keeps another picture here. */
  private picturesStayNotice(): string | undefined {
    const { egress, ephemeral } = this.host;
    if (ephemeral || egress.picturesStay !== 'untold') return undefined;
    egress.picturesStay = 'told';
    return 'A command in this conversation took a picture of the screen, so picture files and 3D views stay on this Mac for the rest of it. To show a hosted model one, attach the picture to a message, or start over with /clear.';
  }

  /** Counts a failed or refused call of the tool towards the heavy model, unless it asks that model itself. */
  private strike(state: TurnState, name: string, reason: string, now?: boolean) {
    if (traitsOf(state.byName.get(name)).asksHeavy) state.stepFailed = true;
    else this.host.strike(state, reason, now);
  }

  /** Answers a call quail stops before it can run, and shows it as the refusal says. `sent` is what the model wrote. */
  private *turnDown(refusal: Refusal, answer: CallAnswer, state: TurnState, sent: unknown): Generator<AgentEvent> {
    if ('notice' in refusal.shown) {
      answer.label = '';
      answer.answer(refusal.history, undefined, { failed: true });
      yield { type: 'notice', text: refusal.shown.notice };
      answer.outcome({ ok: false, refused: refusal.refused });
    } else {
      answer.label = refusal.shown.label;
      yield answer.refuse(refusal.history, refusal.shown.summary, refusal.shown.output, refusal.refused);
    }
    const why = refusal.shown.summary;
    state.refused.add({
      tool: answer.name,
      // A repeated call is told in one of two ways (repeatedCall), which may take turns: one reason, so its short form.
      told: refusal.refused === 'repeated' ? why : refusal.history,
      ...(refusal.refused === 'invalid_args'
        ? { why: `${why}: ${firstIssue(refusal.history)}`, sent: JSON.stringify(sent) }
        : { why }),
    });
    if (refusal.strike) this.strike(state, answer.name, refusal.strike, refusal.escalate);
    else state.stepFailed = true;
  }

  /**
   * What a call can do, what it could send out, and whether it runs, asks or is denied. One look at the disk for all
   * three: they compare the same paths with the same secret locations.
   */
  private judge(
    tool: ToolDef,
    args: Record<string, unknown>,
    recovered: boolean,
    signal: AbortSignal,
    /** The call is proposed in the background, where decide() judges who gets it (EgressPolicy.callEgress). */
    isProposed = false,
  ): Judged {
    return inOneLook(() => {
      const risk = this.riskOf(tool, args, signal);
      const reads = this.host.policy.readsOfCall(tool, args);
      const egress = this.host.policy.callEgress(tool, args, reads, isProposed);
      return { risk, egress, reads, need: this.host.approval(tool, args, risk, egress, recovered) };
    });
  }

  /**
   * The refusal by a deny rule on a file that the card has, by its real path. The rules judge a call as it is spelled,
   * after the tool found its files: a link it names may lead to another file by then. Undefined when none denies.
   */
  private deniedByFiles(
    tool: ToolDef,
    args: Record<string, unknown>,
    proposed: Proposed | undefined,
    { risk, egress, need }: Judged,
  ): Approval | undefined {
    const files = proposed?.shown.files?.map(({ path }) => path);
    if (!files?.length || need.deny) return undefined;
    const byFiles = this.host.approval(tool, { ...args, files }, risk, egress, false);
    return byFiles.deny ? byFiles : undefined;
  }

  private riskOf(tool: ToolDef, args: Record<string, unknown>, signal: AbortSignal): Risk {
    return typeof tool.risk === 'function' ? tool.risk(args as never, this.host.ctx(signal)) : tool.risk;
  }

  /**
   * What the call would leave behind, with all that led to it, or why there can't be such an act. Undefined for a call
   * that only looks, and in a schedule's run, which may do nothing else (unattendedRefusal).
   */
  private proposalFor(
    tool: ToolDef,
    args: Record<string, unknown>,
    signal: AbortSignal,
  ): Proposed | { problem: string } | undefined {
    if (!tool.effect || (this.host.unattended && !this.host.background)) return undefined;
    const draft = draftOf(tool, args, this.host.ctx(signal));
    return draft && !('problem' in draft) ? proposalOf(tool, args, draft, this.host.labels.label) : draft;
  }

  /**
   * Notes what a tool's words bring into the conversation, before the model reads them. When its model may not have
   * that, they stay out and nothing is noted: this is then what the model reads in their place.
   */
  private async leftOutOf(brings: Label | undefined, signal: AbortSignal): Promise<string | undefined> {
    const { config, model, background, labels } = this.host;
    const label = brings ?? UNLABELLED;
    const kinds = await keptFrom(config.host, model, carriedBy(label, !!background, sharedKinds(config)), signal);
    if (kinds.length) return leftOutFor(kinds, model);
    labels.note(label);
  }

  /** Why a session that nobody watches doesn't run this call, with its row's summary. Undefined when it may go on. */
  private unattendedProblem(
    tool: ToolDef,
    args: Record<string, unknown>,
    label: string,
    proposed: boolean,
    signal: AbortSignal,
  ): { told: string; summary: string } | undefined {
    const { background, openable, labels, config } = this.host;
    const risk = this.riskOf(tool, args, signal);
    if (!background) {
      const told = unattendedRefusal(tool, args, { risk, label, openable });
      return told ? { told, summary: NOT_ALLOWED_UNATTENDED } : undefined;
    }
    const told = backgroundRefusal(tool, args, {
      ...{ risk, label, proposed, read: labels.label, shared: sharedKinds(config) },
      openable: openable ?? new Openable(0), // without a list, nothing may be opened
    });
    return told ? { told, summary: NOT_ALLOWED_IN_BACKGROUND } : undefined;
  }

  /**
   * Hands a call of a background session over, where the owner's standing yes is looked for: nobody is there to ask,
   * and what was allowed for chats doesn't count. The run's own limits come first, and can only stop it or make it ask.
   */
  private async *propose(
    proposed: Proposed,
    {
      tool,
      args,
      answer,
      state,
    }: { tool: ToolDef; args: Record<string, unknown>; answer: CallAnswer; state: TurnState },
    by: {
      background: BackgroundHost;
      need: Approval;
      block: (output: string, summary: string) => AgentEvent;
      /** The call as the repeat guard counts it. */
      counted: Record<string, unknown>;
      signal: AbortSignal;
    },
  ): AsyncGenerator<AgentEvent, 'stop' | undefined> {
    const limit = limitOf(by.background, proposed);
    if (limit.refuse !== undefined) {
      yield by.block(limit.refuse, NOT_ALLOWED_IN_BACKGROUND);
      return;
    }
    const started = Date.now();
    yield answer.start();
    // As in run(): telling a client can be what finds it gone.
    if (by.signal.aborted) {
      state.stepFailed = true;
      yield answer.refuse(INTERRUPTED_BEFORE_RUN, 'interrupted');
      return 'stop';
    }
    // That it would ask in a chat (need.ask) is no reason by itself: a standing yes is there to answer that.
    const reason = by.need.reason ?? proposed.asks ?? limit.ask;
    const answered = await this.host.actions.propose(proposed, reason, by.signal);
    const leftOut = await this.leftOutOf(broughtBy(answered, tool, args), by.signal);
    const told = leftOut === undefined ? answered : actLeftOut(leftOut, answered);
    state.repeats.ran(answer.name, by.counted, false);
    if (!told.isError && tool.changes?.(args)) state.repeats.changedOwn(answer.name, args);
    yield answer.defer(told, Date.now() - started);
    if (by.signal.aborted) return 'stop';
    if (told.isError) this.host.strike(state, `${answer.name} kept failing`);
  }

  /** Does an act that the owner, or a rule of theirs, said yes to, through its row in `effects`. */
  private async actNow(
    proposed: Proposed,
    tool: ToolDef,
    args: Record<string, unknown>,
    by: 'owner' | 'rule',
    callId: string,
    signal: AbortSignal,
  ): Promise<ToolResult> {
    const told = await this.host.actions.actNow(proposed, by, callId, signal);
    const { output, summary, isError, effect, effectKey } = told;
    return { output, summary, isError, effect, effectKey, brings: broughtBy(told, tool, args) };
  }

  /**
   * Keeps for the record that the owner said no to an act, or changed it. Not of a conversation with money records: the
   * row has the act's words, which other conversations may be told, and to those they have just said no.
   */
  private keepTurnedDown(act: Proposed, as: 'declined' | 'edited', callId: string): void {
    if (goesThroughRow(act) && !this.host.egress.holdsMoney) this.host.actions.turnedDown(act, as, callId);
  }

  /** Plan mode only reads: whether it keeps a call of this risk from running. */
  private planModeStops(name: string, risk: Risk): boolean {
    if (!this.host.planMode) return false;
    return !this.host.visibleTools().some((t) => t.name === name) || risk === 'write' || risk === 'exec';
  }

  /**
   * The call as the owner changed it, or why that one can't run. Plan mode, the deny rules and the PreToolUse hooks
   * have judged only the call the model made, so they judge the changed one too (`stopped` when one of them says no).
   * So does the tool itself (ToolDef.refusal) for an act that goes through its row, as nobody calls run() for that one.
   * It never asks: the owner wrote it. A change that changes nothing has been judged already, and its hooks have run.
   */
  private async *judgeEdit(
    tool: ToolDef,
    args: Record<string, unknown>,
    edit: Record<string, unknown>,
    /** What the card showed. */
    before: Proposed | undefined,
    opts: CallOptions,
  ): AsyncGenerator<
    AgentEvent,
    | { args: Record<string, unknown>; judged?: Judged; proposed?: Proposed }
    | {
        problem: string;
        stopped?: boolean;
        /** What the model reads in place of the problem, when it may not have what that is made of. */
        leftOut?: string;
      }
  > {
    const edited = editedCall(tool, args, edit);
    if ('problem' in edited || isDeepStrictEqual(edited.args, args)) return edited;
    const judged = this.judge(tool, edited.args, false, opts.signal);
    if (this.planModeStops(tool.name, judged.risk)) return { problem: 'plan mode is read-only', stopped: true };
    if (judged.need.deny) return { problem: deniedEdit(judged.need), stopped: true };
    const proposed = this.proposalFor(tool, edited.args, opts.signal);
    if (proposed && 'problem' in proposed) {
      // Why there can't be such an act is said from what the tool looked up.
      return { ...proposed, leftOut: await this.leftOutOf(tool.brings?.(edited.args as never), opts.signal) };
    }
    if (!hasSameFiles(before?.shown, proposed?.shown)) return { problem: OTHER_FILES, stopped: true };
    if (before?.notBefore !== proposed?.notBefore) return { problem: OTHER_TIME, stopped: true };
    const pre = await this.host.runHook('PreToolUse', opts.signal, { tool: tool.name, args: edited.args });
    for (const text of pre?.warnings ?? []) yield { type: 'notice', text };
    if (pre?.block) return { problem: hookedEdit(pre.block), stopped: true };
    if (proposed && goesThroughRow(proposed)) {
      const { refused, unchecked } = await refusalOf(tool, edited.args, this.host.ctx(opts.signal));
      const problem = refused?.output ?? unchecked;
      if (problem !== undefined) {
        const brings = refused?.brings ?? tool.brings?.(edited.args as never);
        return { problem, leftOut: await this.leftOutOf(brings, opts.signal) };
      }
    }
    return { args: edited.args, judged, proposed };
  }

  /** The user said to run commands like this one outside the sandbox this session (see `unsandboxed`). */
  private runsOutsideSandbox(name: string, args: Record<string, unknown>): boolean {
    if (name !== 'run_command' || typeof args.command !== 'string' || args.background) return false;
    const command = args.command;
    if (!this.host.unsandboxed.length || pathRunsFromWritable(this.host.cwd)) return false;
    return this.host.unsandboxed.some((prefix) => matchesRerunPrefix(command, prefix));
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
    o: { ctx: ToolContext; egress?: Egress; answerId: string; opts: CallOptions },
  ): AsyncGenerator<AgentEvent, { result: ToolResult; stop: boolean }> {
    if (!o.opts.interactive) return { result: first, stop: false };
    const command = String(args.command ?? '');
    const network = o.egress ? egressReason(o.egress) : undefined;
    const block = first.sandboxBlocked ?? {};
    const guarded = guardedAttempt(block);
    const changed = changeAttempt(block);
    const unclear = unclearAttempt(block);
    const opened = guardedUses(block).find(({ act }) => act === 'open')?.what ?? (unclear && 'what may be private');
    const why = [guarded && `it tried to ${guarded}`, changed, unclear, network].filter(Boolean).join('; ');
    // No "don't ask again" after a taint, for what is or may be private or quail's settings (a yes there is about this
    // one time), or while a bare program name could resolve to a file the model wrote.
    const isOnce = network || guarded || changed || unclear || pathRunsFromWritable(this.host.cwd);
    const prefix = isOnce ? undefined : rerunPrefix(command);
    const answer = await o.opts.approve({
      tool,
      label: tool.label?.(args as never) ?? command,
      args,
      risk,
      // A reason makes any approver that can't show this dialog say no.
      reason: why || 'it would run outside the sandbox',
      sandboxBlocked: { ...first.sandboxBlocked, prefix: prefix?.join(' '), network },
    });
    if (answer === 'always' && prefix) this.host.unsandboxed.push(prefix);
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
    if (opened) this.host.egress.note(`ran a command that opened ${opened}`);
    const summary = `${again.summary ?? 'done'} · outside the sandbox`;
    return { result: { ...again, output: `${RERUN_NOTE}\n${again.output}`, summary }, stop: false };
  }

  /**
   * Ask the user about a call. 'always' and 'project' also remember the answer; `edit` is what they changed in it, for
   * editedCall to judge, and `askedAbout`, `approvedFiles` and `shownSend` what their yes is about. `shown` is what an
   * act for the owner would do: it takes the place of the tool's preview, which would only say it again.
   */
  private async askToRun(
    tool: ToolDef,
    args: Record<string, unknown>,
    risk: Risk,
    need: Approval,
    label: string,
    opts: CallOptions,
    shown?: EffectShown,
  ): Promise<
    | { declined: ApprovalAnswer }
    | ({ edit?: Record<string, unknown> } & Pick<ToolContext, 'askedAbout' | 'approvedFiles' | 'shownSend'>)
  > {
    const approvedFiles = traitsOf(tool)
      .readsFiles?.(args)
      .flatMap((file) => realTarget(resolvePath(this.host.cwd, file)) ?? []);
    const isDiff = tool.preview && traitsOf(tool).writesPath && typeof args.path === 'string';
    const askedAbout = isDiff ? await fileAskedAbout(this.host.cwd, String(args.path)) : undefined;
    const looking = this.host.ctx(opts.signal);
    const shownSend = await tool.sendShown?.(args as never, looking).catch(() => undefined);
    const ctx = { ...looking, askedAbout, shownSend };
    const preview = shown ? undefined : await tool.preview?.(args as never, ctx).catch(() => undefined);
    const rule = need.reason ? undefined : suggestRule(tool.name, args, this.host.cwd, traitsOf(tool));
    const answer = await opts.approve({
      tool,
      label,
      args,
      risk,
      preview,
      reason: need.reason,
      rule,
      ...(shown && { shown }),
    });
    if (answer === 'always') this.allowForSession(tool.name, rule);
    if (answer === 'project' && rule) this.host.allowForProject(rule);
    // A change that is missing is an empty one, never a yes to the call as it was.
    const about = { askedAbout, approvedFiles, shownSend };
    if (typeof answer === 'object' && 'edit' in answer) return { edit: answer.edit ?? {}, ...about };
    if (answer === 'no' || typeof answer === 'object') return { declined: answer };
    return about;
  }

  /** exit_plan: show the plan for approval, and tell the model what the user decided. */
  private async *exitPlanCall(
    plan: string,
    answer: CallAnswer,
    refuse: (output: string, summary: string) => AgentEvent,
    opts: CallOptions,
  ): AsyncGenerator<AgentEvent, 'stop' | undefined> {
    if (!this.host.planMode) {
      const out = 'The plan is already approved — go ahead and do the work.';
      answer.answer(out);
      yield answer.end({ output: out, hidden: true });
      answer.outcome({ ok: true });
      return;
    }
    const r = yield* this.host.approvePlan(plan, opts.approve);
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
    const out = `The user approved the plan${this.host.auto ? ' and turned on auto mode' : ''}. Implement it now, step by step${this.host.plan.length ? ', marking progress with the plan tool' : ''}. Verify the result when done.`;
    answer.answer(out);
    answer.label = 'plan';
    yield answer.end({ output: out, summary: 'approved', display: plan });
    answer.outcome({ ok: true });
  }

  /**
   * ask_user: put the model's question to the user through the turn's approver, and tell the model what they chose.
   * It is asked before any permission rule, hook or auto-approve logic, so nothing but the approver answers it: auto
   * mode waits for the user too. An approver that knows nothing of questions (a headless run, the eval harness)
   * answers yes or no, which reads as no answer, and the turn goes on with the model's own choice: unlike a declined
   * approval, a skipped question does not stop the turn.
   */
  private async *askUserCall(
    tool: ToolDef,
    args: Record<string, unknown>,
    answer: CallAnswer,
    state: TurnState,
    opts: CallOptions,
  ): AsyncGenerator<AgentEvent, 'stop' | undefined> {
    const read = readQuestion(args);
    if ('error' in read) {
      // Counted as the bad arguments it is (see admitCall): the schema can't say "two to six after cleaning".
      yield answer.refuse(read.error, 'bad arguments', read.error, 'invalid_args');
      const why = `bad arguments: ${firstIssue(read.error)}`;
      state.refused.add({ tool: answer.name, told: read.error, why, sent: JSON.stringify(args) });
      this.host.strike(state, 'sent invalid tool arguments');
      return;
    }
    const { question } = read;
    answer.label = question.text;
    answer.risk = 'safe';
    const reply = opts.signal.aborted
      ? 'no'
      : await opts.approve({ tool, label: question.text, args, risk: 'safe', question });
    // Stop while the question waited settles it as 'no'. That is an interrupt, not a skip: telling the model nobody
    // answered would run it on after the user asked to stop. Checked before the answer is read, whatever it is.
    if (opts.signal.aborted) {
      yield answer.refuse(INTERRUPTED_BEFORE_RUN, 'interrupted');
      return 'stop';
    }
    // Recorded as a call that changed nothing, so a model that keeps asking the same question is stopped as a repeat.
    state.repeats.ran(answer.name, args, false);
    const result = questionResult(question, reply);
    answer.outcome({ ok: true });
    answer.answer(result.output);
    yield answer.end(result);
  }

  /**
   * Remember a "don't ask again this session" answer. For run_command that is the command pattern its label named,
   * the rule the project answer offers (`run_command(npm test*)`), so a later `rm -rf x` still asks; a command with
   * no rule offers no such answer, and one that arrives anyway remembers nothing. Any other tool's covers the tool.
   */
  private allowForSession(tool: string, rule: string | undefined) {
    if (tool !== 'run_command') this.host.allowed.add(tool);
    else if (rule) this.host.allowed.add(rule);
  }
}

/** What the tool itself has against the call (ToolDef.refusal), or why it couldn't find that out. */
async function refusalOf(
  tool: ToolDef,
  args: Record<string, unknown>,
  ctx: ToolContext,
): Promise<{ refused?: ToolResult; unchecked?: string }> {
  try {
    return { refused: await tool.refusal?.(args as never, ctx) };
  } catch (e) {
    return { unchecked: `quail could not check it first: ${e instanceof Error ? e.message : String(e)}` };
  }
}

/** The summary of a call whose result the model may not have. */
const LEFT_OUT = 'left out';

/** Why a call the owner changed can't run when the tool found other files for it than it had for the card. */
const OTHER_FILES = "its files aren't the ones on the card any more";

/** The same for the time it goes out at, which the owner read on the card: this Mac can be in another zone by now. */
const OTHER_TIME = "the time it goes out at isn't the one on the card any more";

/**
 * A result that the model may not have, with `leftOut` in its place. Built up from what tells of the call and not of its
 * result, so that a part of a result that is added later doesn't slip through.
 */
function resultLeftOut(leftOut: string, result: ToolResult): ToolResult {
  const { isError, wrote, edited, effect, effectKey, ownerNotice, progressed, idle, moved, textHeldBack } = result;
  const ofTheCall = { isError, wrote, edited, effect, effectKey, ownerNotice, progressed, idle, moved, textHeldBack };
  return { ...ofTheCall, output: leftOut, summary: LEFT_OUT };
}

/**
 * The same of an act, which has happened or waits. Its summary is one of quail's own and says how it stands, and without
 * that the model would do it again.
 */
function actLeftOut(leftOut: string, act: Pick<ToolResult, 'summary' | 'isError' | 'effect' | 'effectKey'>): Answered {
  const { summary = 'done', isError, effect, effectKey } = act;
  return {
    output: `${leftOut} The owner reads beside this call: "${summary}". Do not make it again.`,
    summary,
    isError,
    effect,
    effectKey,
  };
}

/** What the answer to an act brings into the conversation: what its row holds, and what a call of the tool brings. */
function broughtBy(told: Answered, tool: ToolDef, args: Record<string, unknown>): Label {
  const usual = tool.brings?.(args as never) ?? UNLABELLED;
  return told.brings ? joined(told.brings, usual) : usual;
}

/**
 * Whether any of these calls runs a subagent (ToolTraits.runsAgent): its requests displace this conversation from the
 * server's cache, so the next step resumes rather than reusing the last prefill. An unknown tool runs none.
 */
export function callsRunAgent(calls: ToolCall[], callable: Map<string, ToolDef>): boolean {
  return calls.some((c) => traitsOf(callable.get(toolAsked(c, callable))).runsAgent);
}
