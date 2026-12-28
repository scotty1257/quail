import type { ToolCall } from 'ollama';
import type { Think } from '../llm/backend';
import type { ModelUse } from '../llm/modeluse';
import type { Risk, ToolDef } from '../tools/registry';
import { asksAsText } from './approval';
import type { LeftOut } from './compaction';
import type { View } from './conversation';
import type { ToolOutcome } from './failures';
import { RefusedStreak } from './refused';
import type { PicturesLeftOut } from './refusedpicture';
import { RepeatedCalls } from './repeats';
import type { Owed } from './steer';
import { StuckWatch } from './stuck';

/**
 * Model steps the plan reminder waits after a call to the plan tool. That call's own result shows the plan, so
 * sending it again on the next few steps only lengthens the requests a local model has to read.
 */
export const PLAN_REMINDER_GAP = 4;

/**
 * A size of the conversation as it was last counted: `tokens` for its first `messages` messages, as `model` got them.
 * `reasoning` is how much of the tokens is the model's own reasoning (CarriedReasoning), in detailChars: it stops going
 * back when anything before it changes, and the rest of the count still holds. `saved` is set for a count from a save of
 * a conversation with reasoning, which was estimated and taken off it.
 */
export interface CountedSize {
  tokens: number;
  messages: number;
  model: string;
  reasoning: number;
  saved?: boolean;
}

/** A conversation before room was made in it, and what the session knew of its size. */
export interface BeforeRoom {
  view: View;
  counted: CountedSize;
  sinceCompaction: number;
}

/**
 * What can end a turn before the model finishes it: the step limit, steps whose calls were all refused, the watchdog (a
 * reply that stalls, repeats itself or never stops thinking), an empty reply, an answer cut off at a token limit or by
 * the provider, or a call that needed an approval and got a no (in an eval, where nobody is there to give one, any call
 * that asks).
 */
export type TurnGuard = 'step-limit' | 'refused-calls' | 'watchdog' | 'empty-reply' | 'cut-off' | 'needs-approval';

/**
 * A load that the turn waited for before the request it was for: the search decision, or restoring the prompt cache,
 * found the model gone. That request finds it there, and counts the load as its own.
 */
export interface EarlierLoad {
  model: string;
  ms: number;
  /** quail's use of the model before that, which tells why it was gone (reloadVerdict). */
  prevUse?: ModelUse;
  /** quail started the model's server first, and part of `ms` is the wait for that. */
  serverStarted?: boolean;
}

/**
 * What one user turn keeps across its steps: the retries it has already spent (each kind is allowed once), failure
 * strikes towards the heavy model, and the rounds of automatic checks and Stop hooks. It lives for one call of
 * Session.run(); the session's own fields hold only what outlasts a turn.
 */
export class TurnState {
  /** How the last step's tool calls ended, for the next answered request's telemetry record. */
  readonly outcomes: ToolOutcome[] = [];
  /** Exact calls already made this turn, to stop a model that keeps repeating one. */
  readonly repeats = new RepeatedCalls();
  /** Steps in a row whose calls were all refused; enough of them end the turn. */
  readonly refused = new RefusedStreak();
  /** Edits that keep failing the same tests (checks.stuckNudge); it nudges once a turn. */
  readonly stuck = new StuckWatch();
  /** Text streamed for the current step, kept for the note an interrupted reply leaves. */
  partial = '';
  /** Failures since the last step whose calls all succeeded; enough of them escalate to the heavy model. */
  strikes = 0;
  /** The turn moved to the heavy model (once per turn). */
  escalated = false;
  /** The heavy model was asked for advice this turn (escalation = "consult", once per turn; the next one hands over). */
  consulted = false;
  /**
   * The heavy model was refused this turn because the conversation read a secret and it runs elsewhere: said once,
   * and not asked again, since the taint stays for the rest of the conversation.
   */
  heavyRefused = false;
  /** Why subagents of this turn ran on its model and not on their own: each reason is said once. */
  readonly toldKept = new Set<string>();
  /** The heavy model couldn't answer a request for advice this turn, for a reason that won't pass: not asked again. */
  heavyFailed = false;
  /** The model a handover took the turn from, for as long as the heavy one has it: the way back if that one fails. */
  handedOverFrom?: string;
  /** Something in the current step failed; a clean step resets the strikes. */
  stepFailed = false;
  /** Automatic `verify` checks that failed this turn (capped by checks.maxRounds). */
  verifyRounds = 0;
  /** Times a Stop hook sent the model back to work (capped at three). */
  stopBlocks = 0;
  /** A file-changing tool succeeded this turn. Unlike Session.turn.edited, verify doesn't clear it. */
  edited = false;
  /** `verify` ran on the edits and hasn't passed: it failed, or was stopped. */
  unverified = false;
  /** The checks that a turn before this one left (owedIn), until this one has made them. */
  owed?: Owed;
  /** The finish gate (checks.finishGate) already sent the model back this turn; it fires once. */
  finishChecked = false;
  /**
   * quail's own file tools changed a UI file (isUiPath) this turn: checks.tryIt applies. A subagent's edits don't
   * count, because quail doesn't know which paths they touched.
   */
  uiEdited = false;
  /** The try-it nudge (checks.tryIt) already sent the model back this turn; it fires once. */
  triedIt = false;
  /** Times a reply that announced a step without taking it was sent back (checks.continueOnAnnounce, at most two). */
  announceNudges = 0;
  /** The calls in the last reply's text that weren't run because the model may only have thought of them. */
  thoughtOf: ToolCall[] = [];
  /** A call was left out of the last reply, which was cut short (Stats.leftOutCall): one with no words isn't empty. */
  leftOutCall = false;
  /** The model was told so already this turn; it is told once. */
  toldThoughtOf = false;
  /**
   * Set when a call written as text didn't run (textNotRun). The text may be quoted from a file or a page, and what the
   * model hears of it can bring it to make the call again, as a real one. So calls ask as that one would have, whatever
   * their tool: a command can come back as write_file. It holds from that reply on ('now') through the later ones
   * ('asks'), until the owner says yes to a call in one of those: the rest of that reply still asks ('approved').
   * Without a yes it holds for the next turn too, and a subagent's for its parent (Session.textHeldBack).
   */
  sentBack: 'now' | 'asks' | 'approved' | undefined;
  /** The next request runs without thinking (the retry after a watchdog trip). */
  noThinkOnce = false;
  watchdogRetried = false;
  serverRestarted = false;
  /** The current step's reply was cut off once already; reset when a step finishes. */
  cutOffRetried = false;
  /** The server rejected the model's tool call in this step once already; reset when a step finishes. */
  badToolCallRetried = false;
  /** Times this step was asked again after a hosted provider's 429, 5xx or dropped connection; reset when a step finishes. */
  hostedRetries = 0;
  /**
   * The server refused this step's request as longer than the context window; unset when a step finishes. `before` is
   * the conversation as it was then, with how big it was: what a turn that gets no answer after all goes back to.
   */
  refusal?: { before: BeforeRoom; answered: boolean };
  /**
   * The mark on the tools' pictures that this step was asked again without, after a refusal that gave no reason
   * (goOnWithout). Unset by the first word of an answer, which shows that it was the pictures; a turn that ends without
   * one gives them back (giveBack).
   */
  triedWithout?: PicturesLeftOut;
  /** Why the turn should move to the heavy model, once the current step's tool calls all have results. */
  pendingEscalation?: string;
  /**
   * The history's estimated size on the heavy model when a handover was refused for not fitting: no new attempt (and
   * no new summary) this turn until the history is smaller than that.
   */
  refusedHandover?: number;
  /** The texts that the owner was told this turn were too long for a model (leavesOut). */
  private readonly leftOut = new Set<string>();
  /** Already said this turn that the context is full with no tool output left to drop. */
  fullContextNoticed = false;
  /** The model's own reasoning was left out this turn to make room, and the owner told so. */
  reasoningLeftOut = false;
  /** The think flag of this turn's previous request; undefined once a subagent has displaced its cache. */
  lastThink?: Think;
  /** Set until a request of this turn has counted it. */
  earlierLoad?: EarlierLoad;
  /** The owner's thinking level at this turn's previous request, so a flip they made reads apart from the router's. */
  lastChosenThink?: Think;
  /** The step whose tool calls last included the plan tool this turn; undefined until one does. */
  planCalledAt?: number;

  /** @param byName every tool callable by name this turn. */
  constructor(readonly byName: Map<string, ToolDef>) {}

  /**
   * Count a failure in this step. True when it is the strike that should escalate: the one that reaches
   * `escalateAfter`, or any with `now` (a loop quail stopped). `escalateAfter` 0 means never, `now` included.
   */
  strike(escalateAfter: number, now = false): boolean {
    this.stepFailed = true;
    this.strikes++;
    return !this.escalated && !!escalateAfter && (now || this.strikes >= escalateAfter);
  }

  /** The open plan may ride in step `step`'s reminder: no plan call this turn, or PLAN_REMINDER_GAP steps since it. */
  planReminderDue(step: number): boolean {
    return this.planCalledAt === undefined || step - this.planCalledAt >= PLAN_REMINDER_GAP;
  }

  /** A step finished: one whose calls all succeeded puts the turn back on track, so only consecutive failures count. */
  endStep() {
    if (!this.stepFailed) this.strikes = 0;
  }

  /**
   * Texts of the conversation were shortened for a model; whether to tell the owner, who hears of each once a turn. A
   * turn handed to a model with a smaller window shortens the same ones again.
   */
  leavesOut(texts: readonly LeftOut[]): boolean {
    const said = this.leftOut.size;
    for (const { name, of } of texts) this.leftOut.add(`${of} ${name}`);
    return this.leftOut.size > said;
  }

  /** A new reply came, and its calls are judged by what happened to those of the replies before it (sentBack). */
  startReply() {
    if (this.sentBack) this.sentBack = this.sentBack === 'approved' ? undefined : 'asks';
  }

  /**
   * A call written as text didn't run: refused, declined or in doubt. One that only reads would not have asked; `risk`
   * is the call's own, where it was worked out before the call was turned down.
   */
  textNotRun(tool: string, risk?: Risk) {
    const def = this.byName.get(tool);
    if (!def || asksAsText(def, risk)) this.sentBack = 'now';
  }

  /**
   * The owner answered a call that asked: yes to one that asked because of sentBack, or no to any. After a no it can
   * come back like one from the text, also when they said yes to another in the same reply; a yes in the reply that
   * sentBack is about says nothing of the call that didn't run.
   */
  answered(yes: boolean) {
    if (!this.sentBack) return;
    if (!yes) this.sentBack = 'now';
    else if (this.sentBack === 'asks') this.sentBack = 'approved';
  }
}
