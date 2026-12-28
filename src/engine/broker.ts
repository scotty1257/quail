import { randomUUID } from 'node:crypto';
import type { ApprovalAnswer } from '../agent/events';
import type { ChoiceAnswer } from '../interaction/approvals';
import { isOptionNumber, isTickedList, type Picks } from '../interaction/question';

/**
 * The answers a decision can settle with: the ones the engine offers, plus 'no', which is also the answer a decision
 * gets when nobody answers it.
 */
export type AnswerName = ChoiceAnswer | 'no';

export interface BrokerOptions {
  /**
   * How long a decision waits for the app before it is answered 'no'. Unset by default: a person can step away and
   * come back to an approval, and Stop, closing the window or losing the app still settle it 'no'.
   */
  deadlineMs?: number;
  /** Makes decision ids; default crypto.randomUUID. Injected in tests. */
  newId?: () => string;
  /** Told when a decision expired, so the app can retire its sheet. */
  onExpired?: (d: { sessionId: string; decisionId: string }) => void;
}

export type AnswerResult = { ok: true } | { ok: false; code: 'stale' | 'invalid'; message: string };

interface PendingDecision {
  sessionId: string;
  offered: ReadonlySet<AnswerName>;
  /** How many options a pick or ticks may name: 0 for a decision that is not a question, so it accepts neither. */
  picks: number;
  timer?: ReturnType<typeof setTimeout>;
  resolve: (answer: ApprovalAnswer) => void;
}

const PLAIN_ANSWERS: ReadonlySet<string> = new Set(['yes', 'always', 'project', 'no']);

const STALE: AnswerResult = {
  ok: false,
  code: 'stale',
  message: 'That decision was already answered or has expired.',
};
const NOT_OFFERED: AnswerResult = {
  ok: false,
  code: 'invalid',
  message: 'That answer was not offered for this decision.',
};
const MALFORMED: AnswerResult = { ok: false, code: 'invalid', message: 'That answer is not a valid choice.' };
const NO_SUCH_OPTION: AnswerResult = {
  ok: false,
  code: 'invalid',
  message: 'That option is not one of the options this question offered.',
};

/**
 * The only gate between a click in the Mac app and a tool running. It fails closed: an answer that is stale, malformed
 * or not offered is rejected and never resolves the decision, and a decision with a deadline that nobody answers in
 * time resolves 'no'. A client
 * can't widen a grant by changing a string, because the answer must be one the engine offered for that decision. A
 * double click can't approve twice, because a settled decision is forgotten and its id answers stale. A late answer
 * after Stop can't run anything, because cancelAll settles the session's decisions 'no' first.
 *
 * A question (ask_user) is a decision that offers 'pick', or 'picks' when it takes several options. It settles with a
 * pick only when the pick names one of the options that decision was opened with, and with ticks only when every one
 * does and none comes twice. One it can't read, one past the list, or one for a decision that did not offer it is
 * rejected like any other bad answer, and the decision keeps waiting.
 */
export class DecisionBroker {
  private readonly deadlineMs: number | undefined;
  private readonly newId: () => string;
  private readonly onExpired: (d: { sessionId: string; decisionId: string }) => void;
  // Only open decisions are kept. A settled id is no longer here, so it answers stale like any unknown id and this map
  // never grows past the decisions that are waiting.
  private readonly pendingById = new Map<string, PendingDecision>();

  constructor(o: BrokerOptions = {}) {
    this.deadlineMs = o.deadlineMs;
    this.newId = o.newId ?? randomUUID;
    this.onExpired = o.onExpired ?? (() => {});
  }

  /**
   * Open a decision; `answer` resolves exactly once, with the client's answer or 'no'. `turnId` is for the caller's
   * own bookkeeping; the broker keys decisions by id and session only. `picks` is how many options a 'pick' or the
   * ticks of 'picks' may name (a question's option count): left out, or anything but a whole number above zero, the
   * decision accepts neither, whatever it offers.
   */
  open(o: { sessionId: string; turnId: string; offered: readonly AnswerName[]; picks?: number }): {
    decisionId: string;
    answer: Promise<ApprovalAnswer>;
  } {
    const decisionId = this.newId();
    if (this.pendingById.has(decisionId)) {
      throw new Error(`decision id ${decisionId} is already pending`);
    }
    let resolve!: (answer: ApprovalAnswer) => void;
    const answer = new Promise<ApprovalAnswer>((r) => {
      resolve = r;
    });
    const timer =
      this.deadlineMs === undefined ? undefined : setTimeout(() => this.expire(decisionId), this.deadlineMs);
    timer?.unref?.();
    this.pendingById.set(decisionId, {
      sessionId: o.sessionId,
      offered: new Set(o.offered),
      picks: optionCount(o.picks),
      timer,
      resolve,
    });
    return { decisionId, answer };
  }

  /**
   * The client's answer. Never throws: anything it can't read is invalid, so a hostile or broken message leaves the
   * decision pending for the real answer.
   */
  answer(sessionId: string, decisionId: string, answer: unknown): AnswerResult {
    try {
      return this.settleWith(sessionId, decisionId, answer);
    } catch {
      return MALFORMED;
    }
  }

  /**
   * Resolve every pending decision of a session 'no', for an interrupt, a close or a lost pipe. Returns how many. The
   * timers are cleared, and onExpired is not called: the caller is the one that ended these decisions.
   */
  cancelAll(sessionId: string): number {
    let count = 0;
    for (const [decisionId, pending] of this.pendingById) {
      if (pending.sessionId !== sessionId) continue;
      this.settle(decisionId, pending, 'no');
      count++;
    }
    return count;
  }

  /** Ids still waiting for a session, for a snapshot. */
  pending(sessionId: string): string[] {
    const ids: string[] = [];
    for (const [decisionId, pending] of this.pendingById) {
      if (pending.sessionId === sessionId) ids.push(decisionId);
    }
    return ids;
  }

  private settleWith(sessionId: string, decisionId: string, answer: unknown): AnswerResult {
    const pending = this.pendingById.get(decisionId);
    if (!pending || pending.sessionId !== sessionId) return STALE;
    const name = answerName(answer);
    if (name === undefined) return MALFORMED;
    if (!pending.offered.has(name)) return NOT_OFFERED;
    const settled = copyAnswer(answer as ApprovalAnswer);
    // Checked on the copy the engine is handed, so the numbers that were judged are the numbers that settle.
    if (name === 'pick' && !namesOption(settled, pending.picks)) return NO_SUCH_OPTION;
    if (name === 'picks' && !namesOptions(settled, pending.picks)) return NO_SUCH_OPTION;
    this.settle(decisionId, pending, settled);
    return { ok: true };
  }

  private expire(decisionId: string): void {
    const pending = this.pendingById.get(decisionId);
    if (!pending) return;
    this.settle(decisionId, pending, 'no');
    this.onExpired({ sessionId: pending.sessionId, decisionId });
  }

  /** Forget a decision, clear its timer and resolve it. Called once per decision, so the answer is final. */
  private settle(decisionId: string, pending: PendingDecision, answer: ApprovalAnswer): void {
    clearTimeout(pending.timer);
    this.pendingById.delete(decisionId);
    pending.resolve(answer);
  }
}

/**
 * The name of an answer from the wire, or undefined when it isn't a well-formed ApprovalAnswer. An object answer must
 * have exactly one own key, so a message can't smuggle a second field past the check. A pick is well formed when it
 * is a whole number from 1 up, and ticks when they are as isPicks says; whether they name options is the decision's
 * to say (DecisionBroker.answer).
 */
export function answerName(answer: unknown): AnswerName | undefined {
  if (typeof answer === 'string') return PLAIN_ANSWERS.has(answer) ? (answer as AnswerName) : undefined;
  if (!isPlainObject(answer)) return undefined;
  const keys = Object.keys(answer);
  if (keys.length !== 1) return undefined;
  const [key] = keys;
  const value = answer[key];
  if (key === 'feedback' && typeof value === 'string') return 'feedback';
  if (key === 'edit' && isPlainObject(value)) return 'edit';
  if (key === 'pick' && isOptionNumber(value)) return 'pick';
  if (key === 'picks' && isPicks(value)) return 'picks';
  return undefined;
}

const PICKS_KEYS: ReadonlySet<string> = new Set(['options', 'words']);

/**
 * Whether a value is the ticks of a question that takes several options: a list of one or more different option
 * numbers, words that are text when there are any, and nothing else beside them.
 */
function isPicks(value: unknown): value is Picks {
  if (!isPlainObject(value) || !Object.keys(value).every((key) => PICKS_KEYS.has(key))) return false;
  const { options, words } = value;
  return isTickedList(options) && (words === undefined || typeof words === 'string');
}

/** Whether an answer is a pick of one of a question's `picks` options, counted from 1. */
function namesOption(answer: ApprovalAnswer, picks: number): boolean {
  return typeof answer === 'object' && 'pick' in answer && isOptionNumber(answer.pick) && answer.pick <= picks;
}

/** Whether an answer is ticks that each name one of a question's `count` options, judged whole again (isPicks). */
function namesOptions(answer: ApprovalAnswer, count: number): boolean {
  if (typeof answer !== 'object' || !('picks' in answer) || !isPicks(answer.picks)) return false;
  return answer.picks.options.every((n) => n <= count);
}

/** How many options a decision's picks may name: the count it was opened with, or none when that can't be read. */
function optionCount(picks: unknown): number {
  return isOptionNumber(picks) ? picks : 0;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * A deep copy of a validated answer, so a later change to the caller's object (an edited command's arguments
 * included) can't change what the engine runs.
 */
function copyAnswer(answer: ApprovalAnswer): ApprovalAnswer {
  return typeof answer === 'string' ? answer : structuredClone(answer);
}
