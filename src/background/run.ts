import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import type { AgentEvent, Session } from '../agent/session';
import type { BackgroundHost, BackgroundRun, Finished, Piece, RunEnd } from '../autonomy/background';
import { QUAIL_SAID } from '../autonomy/label';
import { NUMBERS } from '../autonomy/numbers';
import { type Config, routeModel, sharedKinds } from '../config';
import { TOO_MANY_WAIT } from '../interaction/refusals';
import { requestStat } from '../interaction/turnstats';
import { BackendError, type BackendErrorKind } from '../llm/backend';
import { keptFrom } from '../llm/client';
import { isHosted } from '../llm/providers';
import { beforeModelUse, type HeldModel, letGoOfModel, usedElsewhere } from '../models/inuse';
import { ModelNotReady, readyModel } from '../models/ready';
import { createSession } from '../modes';
import { NOT_BUILT, PURPOSES } from '../modes/background';
import { inRoom, type Patience, withOneModel } from '../schedule/room';
import { setCapturedUpto } from '../store/memory';
import { formatUsd, type RequestCost } from '../util/cost';
import { displayText, plainLine } from '../util/text';
import { rejectOnStop } from '../util/within';
import { dayNow, limitSaid, mayStart, noteSpent } from './budget';
import { keepDraft, type Wanted, wantedReply } from './draft';
import { keepingFinds } from './finds';
import { packetFor } from './packet';
import { effectsOf, inboxNow, moneyFor, noteBegun, noteBroken, noteEnded, noteGiven, noteSession } from './record';

/**
 * A session that quail starts itself, from its first message to its end (docs/superpowers/specs/2026-12-27-assistant/
 * 01-core.md, section 9). Security-sensitive: nobody watches it, it reads what strangers wrote, and it may be on a
 * hosted model. What it may do is decided elsewhere (src/agent/background.ts, src/autonomy/actions.ts); here it gets
 * what it may read, a label that says all of it, and an end.
 */

/** As a schedule waits, but it looks more often: the owner may have pressed something and wait for it. */
const PATIENCE: Patience = { waitMs: 10 * 60_000, lookMs: 2000 };

const OWN_WORK = "Quail's own work";

/** A run on its model: what the session, and a draft that one asks for, have in common. */
interface OnModel {
  /** With one model for everything on this Mac (withOneModel). */
  config: Config;
  model: string;
  signal: AbortSignal;
  /** The model runs on this Mac, and may have everything. */
  here: boolean;
  /** Dollars so far. A draft is paid from the run that asked for it. */
  purse: { usd: number };
}

/**
 * Makes the session, runs it to finish(), saves and closes it, writes its `runs` row and its cost. Never resumes one:
 * `run.id` is new for each try, and `run.cause` the same, by which the effects of the last try are found again.
 *
 * What goes wrong with the run is in what it returns. It throws when the database can't be written, since then nobody
 * knows what was done. `patience`: for a test.
 */
export async function runBackground(
  config: Config,
  run: BackgroundRun,
  { signal, patience = PATIENCE }: { signal: AbortSignal; patience?: Patience },
): Promise<RunEnd> {
  if (!Object.hasOwn(PURPOSES, run.purpose)) return { ...NOTHING_DONE, state: 'failed', problem: NOT_BUILT };
  const model = modelFor(config, run);
  return recorded(run, model, () => {
    const only = withOneModel(config, model);
    return isHosted(model) ? onHosted(only, run, model, signal) : onThisMac(only, run, model, signal, patience);
  });
}

const NOTHING_DONE: Omit<RunEnd, 'state'> = {
  ...{ said: '', label: QUAIL_SAID, leftOut: [], effects: [], turnedAway: 0, usd: 0 },
};

/** The model the owner chose for the assistant, or the chat's own. A feature can say which, and never another one. */
const modelFor = (config: Config, { model }: BackgroundRun): string =>
  routeModel(config, (model !== 'chat' && config.models.assistant) || config.models.chat);

/** `work` with a row of `runs` around it, which has an end also when the work breaks. */
async function recorded(run: BackgroundRun, model: string, work: () => Promise<RunEnd>): Promise<RunEnd> {
  noteBegun(run, model);
  try {
    const { problem, ...rest } = await work();
    const end = { ...rest, ...(problem !== undefined && { problem: whereNobodyTypes(problem, run) }) };
    noteEnded(run.id, end);
    return end;
  } catch (e) {
    noteBroken(run.id, whereNobodyTypes(endOfError(e).problem, run));
    throw e;
  }
}

/**
 * `problem` with the setting that names the run's model in place of /model, which nobody can type here. Two of the
 * errors that any session throws first advise what only the writer of a message can do: that goes.
 */
const whereNobodyTypes = (problem: string, { model }: BackgroundRun): string =>
  problem
    .replace(/\b(?:Try again|Word your message differently), or switch to\b/g, 'Switch to')
    .replace(/\bwith \/model\b/g, `with models.${model === 'chat' ? 'chat' : 'assistant'} in config.toml`);

async function onHosted(config: Config, run: BackgroundRun, model: string, signal: AbortSignal): Promise<RunEnd> {
  const most = config.assistant.spendPerDay;
  if (!mayStart(moneyFor(run), dayNow(most))) return { ...NOTHING_DONE, state: 'stopped', problem: limitSaid(most) };
  return begin(config, run, model, signal);
}

/** One at a time, and never in the place of a model that another quail uses (inRoom). */
async function onThisMac(
  config: Config,
  run: BackgroundRun,
  model: string,
  signal: AbortSignal,
  patience: Patience,
): Promise<RunEnd> {
  const noRoom = new AbortController();
  let held: HeldModel | undefined;
  const either = AbortSignal.any([signal, noRoom.signal]);
  const hears = {
    signal: either,
    log: () => {},
    gaveUp: (other: HeldModel) => {
      held ??= other;
      noRoom.abort();
    },
  };
  let end: RunEnd;
  try {
    end = await inRoom(config, patience, hears, () => begin(config, run, model, either));
  } catch (e) {
    if (!either.aborted) throw e;
    end = { ...NOTHING_DONE, state: 'stopped' }; // it was still waiting for its turn
  }
  if (!held || signal.aborted || end.state !== 'stopped') return end;
  return { ...end, state: 'failed', outage: true, problem: `${usedElsewhere(held)}, and only one model fits.` };
}

/** Gets the model ready and has the session. */
async function begin(config: Config, run: BackgroundRun, model: string, signal: AbortSignal): Promise<RunEnd> {
  let here: boolean;
  try {
    await beforeModelUse(model, signal);
    await rejectOnStop(signal, readyModel(config, model, { log: () => {} }));
    here = await isHere(config, model, signal);
  } catch (e) {
    if (!signal.aborted && !(e instanceof ModelNotReady)) throw e;
    return { ...NOTHING_DONE, ...(signal.aborted ? { state: 'stopped' } : endOfError(e)) };
  }
  return converse(run, { config, model, signal, here, purse: { usd: 0 } });
}

/** Whether the model surely runs on this Mac: only there may one have what no switch covers. */
const isHere = async ({ host }: Config, model: string, signal: AbortSignal): Promise<boolean> =>
  !(await keptFrom(host, model, { holds: ['other'], background: true, shared: [] }, signal)).length;

/** What is known of a session's end when it broke, or when its model could not be had. */
function endOfError(e: unknown): Pick<RunEnd, 'state' | 'outage'> & { problem: string } {
  const problem = displayText(e instanceof Error ? e.message : String(e));
  return { state: 'failed', problem, ...(isOutage(e) && { outage: true }) };
}

/**
 * The failures that say nothing about the work: whatever was asked, nobody would have answered. 'stopped' comes here
 * when the provider began a reply twice and gave up on it both times. Where words of a reply were left, or nothing came
 * at all, the turn ends without an error, and Session.serverGaveUp says so.
 */
const OUTAGES: readonly BackendErrorKind[] = [
  'unavailable',
  'timeout',
  'rate_limit',
  'auth',
  'model_not_found',
  'stopped',
];
const NO_CREDIT = 402;

function isOutage(e: unknown): boolean {
  if (!(e instanceof BackendError)) return e instanceof ModelNotReady;
  // The provider is down, as hostedBusy takes it (src/agent/turn.ts), or the server on this Mac still loads the model.
  const isDown = e.kind === 'server' && (e.status ?? 0) >= 500;
  return isDown || e.status === NO_CREDIT || OUTAGES.includes(e.kind);
}

/** What a session came to so far, as its events tell it. */
class Progress {
  /** Its last answer in words. */
  said = '';
  finished?: { said: string; as?: Finished };
  turnedAway = 0;
  /** Those its calls speak of, also one that an earlier try had proposed. */
  readonly effects = new Set<number>();
  /** Why quail ended the turn before the model did. */
  ended?: string;
  lastNotice?: string;
  /** It ended for the money, after a step whose calls were answered. */
  isOverMoney = false;

  hear(event: AgentEvent): void {
    if (event.type === 'assistant') this.said = event.message.content.trim() || this.said;
    if (event.type === 'tool_end') {
      if (event.result.summary === TOO_MANY_WAIT) this.turnedAway++;
      if (event.result.effect !== undefined) this.effects.add(event.result.effect);
    }
    if (event.type !== 'notice') return;
    this.lastNotice = event.text;
    if (event.ends) this.ended ??= event.text;
  }

  /** Asked after each step: whether the run ends there. */
  isOver(usd: number): boolean {
    this.isOverMoney = usd >= NUMBERS.usd.run;
    return !!this.finished || this.isOverMoney;
  }

  /** How it ended, when nothing threw. A stop says nothing of the work, and finish() that it is done. */
  end({ serverGaveUp }: Session, signal: AbortSignal): Pick<RunEnd, 'state' | 'problem' | 'outage'> {
    if (this.finished) return { state: 'done' };
    if (signal.aborted) return { state: 'stopped' };
    if (this.isOverMoney) return { state: 'stopped', problem: RUN_LIMIT_SAID };
    if (this.ended) return { state: 'failed', problem: this.ended, ...(serverGaveUp && { outage: true }) };
    return this.said ? { state: 'done' } : { state: 'failed', problem: this.lastNotice ?? 'The model gave no answer.' };
  }
}

const RUN_LIMIT_SAID = `It stopped at ${formatUsd(NUMBERS.usd.run)}, the most one run may cost.`;

/** What a request cost, in the event that tells of it; undefined for an event that tells of none. */
function costIn(event: AgentEvent): RequestCost | undefined {
  if (event.type === 'assistant') return requestStat(event.stats);
  return event.type === 'spent' ? event : undefined;
}

/** Has the conversation of `run`, from its one message to its end. */
async function converse(run: BackgroundRun, on: OnModel): Promise<RunEnd> {
  const { config, model, signal, purse } = on;
  const { text, label, leftOut } = packetFor(run.pieces, on.here, sharedKinds(config));
  noteGiven(run.id, label, leftOut);
  const progress = new Progress();
  const background = hostOf(run, on, progress);
  const session = createSession({ config, mode: 'chat', cwd: run.folder ?? homedir(), model, background });
  const { job } = run;
  if (job !== undefined) session.tools = session.tools.map((tool) => keepingFinds(tool, job));
  session.title = titleOf(run);
  const follow = following(run.id, session);
  let end: Pick<RunEnd, 'state' | 'problem' | 'outage'>;
  try {
    const events = session.run(text, {
      ...{ signal, brings: label, label: session.title },
      approve: async () => 'no', // nobody is there: whatever asks is turned down
      isOver: () => progress.isOver(purse.usd),
    });
    for await (const event of events) {
      follow();
      const cost = costIn(event);
      if (cost) pay(cost, run.id, session.model, purse);
      progress.hear(event);
    }
    end = progress.end(session, signal);
  } catch (e) {
    end = signal.aborted ? { state: 'stopped' } : endOfError(e);
  }
  try {
    session.saveAtExit();
    follow();
  } finally {
    // Not Session.close(), which would end what the owner has going in the same folder: their servers and jobs are known
    // by the folder alone.
    letGoOfModel(session);
  }
  return {
    ...end,
    ...(!end.problem && session.unsaved && { problem: `The conversation could not be saved: ${session.unsaved}` }),
    said: progress.finished?.said ?? progress.said,
    ...(progress.finished && { calledFinish: true as const }),
    ...(progress.finished?.as && { finished: progress.finished.as }),
    ...{ label: session.labels.label, leftOut, turnedAway: progress.turnedAway, usd: purse.usd },
    effects: [...new Set([...progress.effects, ...effectsOf(run.id)])].sort((a, b) => a - b),
  };
}

/** What it was about, by the first thing it was given: code wrote that, and it is what the transcript shows. */
const titleOf = ({ pieces }: BackgroundRun): string => plainLine(pieces[0]?.heading ?? '') || OWN_WORK;

function pay(cost: RequestCost, run: string, model: string, purse: OnModel['purse']): void {
  noteSpent({ run, what: 'run', model, cost });
  // By the rule of the day: a price that nobody said is taken for a low one, or such a provider would have no limit.
  purse.usd += (cost.costUsd ?? 0) + (cost.costUnknown ? NUMBERS.usd.unknown : 0);
}

/**
 * Keeps up with the conversation as it is saved, and not only at the end, since a run can be killed. Memory is made of
 * what the owner says, and nobody has said anything here: marked as read, it is never looked at, and what they add when
 * they go on with it is. So only what the run itself has saved is marked: what comes after that in the saved row may be
 * the owner's, who wrote there meanwhile. The run then goes on in a second copy (SavedCopy), and its row names that.
 */
function following(run: string, { savedCopy }: Session): () => void {
  let kept: { uid?: string; count: number } = { count: 0 };
  return () => {
    const { uid, count } = savedCopy;
    if (uid === undefined || (uid === kept.uid && count === kept.count)) return;
    noteSession(run, uid);
    const { id } = savedCopy;
    if (id !== undefined) setCapturedUpto(id, count);
    kept = { uid, count };
  };
}

function hostOf(run: BackgroundRun, on: OnModel, progress: Progress): BackgroundHost {
  return {
    run,
    since: inboxNow(),
    finish: (said, as) => {
      progress.finished = { said, as };
    },
    draft: (wanted) => writeDraft(run, on, wanted),
  };
}

/**
 * Has a session of its own write a reply. It sees the thread and nothing that `run` read, so that nobody but the people
 * in the thread has words in it; only a note brings the label of the run along. It goes on in the room and on the model
 * the run has, which waits for it.
 */
async function writeDraft(run: BackgroundRun, on: OnModel, wanted: Wanted): ReturnType<BackgroundHost['draft']> {
  const reply = wantedReply(wanted, on.config.mail.address);
  if ('problem' in reply) return reply;
  const { leftOut } = packetFor(reply.pieces, on.here, sharedKinds(on.config));
  if (leftOut.length)
    return { problem: `Nothing was written: ${on.model} may not have what the reply is written from.` };
  const own = draftRun(run, reply.pieces);
  const end = await recorded(own, on.model, () => converse(own, on));
  if (end.state !== 'done') return { problem: `Nothing was written. ${end.problem ?? 'It was stopped.'}` };
  return keepDraft(own, { ...reply, thread: wanted.thread, text: end.said, label: end.label });
}

const draftRun = (
  { job, ref, cause, mission, folder, model }: BackgroundRun,
  pieces: readonly Piece[],
): BackgroundRun => ({
  ...{ id: randomUUID(), purpose: 'draft', job, ref, cause, mission, folder, model, pieces, ownWords: '' },
});
