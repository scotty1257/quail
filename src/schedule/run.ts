import { homedir } from 'node:os';
import type { Session } from '../agent/session';
import { namedPaths } from '../attachments';
import { type Config, routeModel } from '../config';
import { firstMessageTitle } from '../interaction/text';
import { beforeModelUse, type HeldModel, usedElsewhere } from '../models/inuse';
import { checkProfile, failed, loadProfile } from '../models/profile';
import { readyModel } from '../models/ready';
import { createSession } from '../modes';
import { shutdown } from '../shutdown';
import { markUnseen, takeDbRecovery } from '../store/db';
import { setCapturedUpto } from '../store/memory';
import { noteEnded, noteStarted, type Schedule, scheduleById, wasRemoved } from '../store/schedules';
import { briefingPrompt } from '../today';
import { displayText, headText, plainLine } from '../util/text';
import { isLogged, removeFiles, takeLock, trimLog } from './files';
import { type Launchd, macLaunchd, removeAgent } from './launchd';
import { type Notify, showNotification } from './notify';
import { type Patience, waitForRoom, withOneModel } from './room';

/**
 * One run of a schedule: `quail schedule fire <id>`, which launchd starts. Nobody is there, so whatever comes of it is
 * said in a notification and kept in the schedule's row, and the conversation is one that only looks things up
 * (src/agent/unattended.ts).
 */

/** The parts of the Mac a run touches, which a test replaces. */
export interface RunParts extends Patience {
  launchd: Launchd;
  notify: Notify;
  /** Writes a line in the schedule's log. */
  log: (line: string) => void;
  /** How long a run may take. */
  limitMs: number;
}

/** Far more than an answer takes. A run that never ended would keep every later one of its schedule from starting. */
export const RUN_LIMIT_MS = 60 * 60_000;

/** How long a run waits for a model that is in use in another quail: longer than an answer takes, short of being late. */
const ROOM_WAIT_MS = 10 * 60_000;
const ROOM_LOOK_MS = 10_000;

/** This Mac. What a run prints goes in its log, as its agent's file says. */
export const macParts = (): RunParts => ({
  launchd: macLaunchd(),
  notify: showNotification,
  log: (line) => console.log(`${new Date().toISOString()} ${displayText(line)}`),
  limitMs: RUN_LIMIT_MS,
  waitMs: ROOM_WAIT_MS,
  lookMs: ROOM_LOOK_MS,
});

/** The prompt that stands for `quail today`. */
const isBriefing = (prompt: string) => prompt.trim().toLowerCase() === 'today';

const STOPPED = 'It was stopped before it finished.';
/** How much of a reason is kept, and how much of it a notification has room for. */
const REASON_KEPT = 500;
const REASON_SHOWN = 180;

/** A reason on one line, with nothing in it a terminal acts on: it can hold a server's words. */
const oneLine = (reason: string) => headText(plainLine(displayText(reason)), REASON_KEPT);

/** What notifications and lists call a schedule. The prompt stays out of a notification, which shows on a locked screen. */
export const scheduleName = (s: Pick<Schedule, 'id' | 'timing'>) => `Schedule ${s.id} (${s.timing})`;

/** Tells the owner, in a notification and, but for `show`, in the log. Whether the notification was shown. */
type Tell = (text: string) => boolean;

/**
 * Runs a schedule once. It does nothing while another run of it goes on, and one that was removed only cleans up after
 * itself. Never throws: a run that fails says so in a notification.
 */
export async function fireSchedule(config: Config, id: number, parts: RunParts = macParts()): Promise<void> {
  trimLog(id);
  const show: Tell = (text) => config.ui.notify && parts.notify('quail', text);
  const tell: Tell = (text) => {
    parts.log(text);
    return show(text);
  };
  try {
    const schedule = scheduleById(id);
    if (schedule) await runLocked(config, schedule, parts, tell);
    if (!scheduleById(id)) isGone(parts, id, { tell, show });
  } catch (e) {
    tell(`Schedule ${id} failed: ${headText(oneLine((e as Error).message), REASON_SHOWN)}`);
  }
}

/**
 * For a schedule that isn't in the database. One the owner removed is cleaned up without a word. Any other they still
 * count on: the database was damaged and set aside, or replaced. They are told, and until a notification has told them
 * its agent stays, to try again at the next time, and `quail doctor` names it. The log says it once.
 */
function isGone({ launchd, log }: RunParts, id: number, { tell, show }: { tell: Tell; show: Tell }): void {
  if (wasRemoved(id)) {
    forget(launchd, id);
    return;
  }
  const lost = takeDbRecovery();
  if (lost) {
    tell(`Schedule ${id} didn't run: ${headText(oneLine(lost), REASON_SHOWN)}`);
    return;
  }
  const text = `Schedule ${id} can't run any more: it is not in quail's database. Make it again with quail schedule add.`;
  if (!isLogged(id, text)) log(text);
  if (show(text)) forget(launchd, id);
}

/** Removes what is left of a schedule that is gone from the database. Its agent goes last, since that ends this run. */
function forget(launchd: Launchd, id: number): void {
  removeFiles(id);
  removeAgent(launchd, id);
}

async function runLocked(config: Config, schedule: Schedule, parts: RunParts, tell: Tell): Promise<void> {
  const lock = takeLock(schedule.id);
  if (!lock) return parts.log(`${scheduleName(schedule)} is still running, so this run was left out.`);
  let session: Session | undefined;
  let settled = false;
  /** Keeps how the run went and says so, once. Nothing is said of a schedule that was removed meanwhile. */
  const settle = (failure?: string) => {
    if (settled) return;
    settled = true;
    const { unsaved, saved } = keep(session);
    const why = failure ?? (unsaved && `The conversation could not be saved: ${unsaved}`);
    const reason = why === undefined ? undefined : oneLine(why);
    markForOwner(session);
    if (isNoted(schedule.id, { failure: reason, session: saved }, parts.log))
      tell(outcomeText(schedule, reason, saved));
  };
  // Logging out, or a crash: the process ends without coming back here.
  const removeStep = shutdown.onShutdown(() => settle(STOPPED));
  const stop = new AbortController();
  /** Why quail ended the run itself: the first reason counts. */
  let ended: string | undefined;
  const end = (why: string) => {
    ended ??= why;
    stop.abort();
  };
  const tooLong = `It took longer than ${Math.round(parts.limitMs / 60_000)} minutes, so quail stopped it.`;
  const limit = setTimeout(() => end(tooLong), parts.limitMs);
  const gaveUp = (held: HeldModel) => end(inUseText(held, schedule.id));
  try {
    noteStarted(schedule.id);
    parts.log(`${scheduleName(schedule)} started.`);
    const failure = await answer(config, schedule.prompt, {
      ...{ signal: stop.signal, parts, gaveUp },
      opened: (s) => (session = s),
    });
    settle(ended ?? failure);
  } catch (e) {
    settle(ended ?? (e as Error).message);
  } finally {
    clearTimeout(limit);
    removeStep();
    lock.release();
  }
}

/** Short enough for a notification, whose room the command at its end needs. */
const inUseText = (held: HeldModel, id: number) =>
  `${usedElsewhere(held)}, and only one model fits. To run it later: quail schedule run ${id}`;

/**
 * Saves the conversation a last time. Returns the id it is saved under, if it is, and why any of it is not: a run
 * whose answer is nowhere has failed. Never throws.
 */
function keep(session: Session | undefined): { saved?: string; unsaved?: string } {
  if (!session?.conversation.view.messages.length) return {};
  try {
    session.saveAtExit();
    leaveToOwner(session);
  } catch (e) {
    return { saved: savedAs(session), unsaved: session.unsaved ?? (e as Error).message };
  }
  return { saved: savedAs(session), unsaved: session.unsaved };
}

/**
 * Marks the conversation as one with a reply its owner has not seen: nobody watched the run. An open Quail shows that
 * within MARKS_EVERY_MS. The run went as it did either way, so a database that can't be written is let be.
 */
function markForOwner(session: Session | undefined): void {
  try {
    if (session?.savedUid !== undefined) markUnseen(session.savedUid);
  } catch {
    // The notification still says that the run answered.
  }
}

/** A conversation that was never saved has an id too, which leads nowhere. */
const savedAs = (session: Session) => (session.savedUid === undefined ? undefined : session.savedId);

/**
 * Writes down how a run went. False when its schedule was removed meanwhile. A database that can't be written says
 * nothing about that, so the owner is told.
 */
function isNoted(id: number, run: { failure?: string; session?: string }, log: RunParts['log']): boolean {
  try {
    return noteEnded(id, run);
  } catch (e) {
    log(`How the run went could not be saved: ${(e as Error).message}`);
    return true;
  }
}

/** What the notification says. The first words of the conversation's id are how `quail -r` finds it. */
function outcomeText(schedule: Schedule, reason: string | undefined, saved: string | undefined): string {
  if (reason !== undefined) return `${scheduleName(schedule)} failed: ${headText(reason, REASON_SHOWN)}`;
  const command = saved ? ` (quail -r ${saved.slice(0, 8)})` : '';
  return `${scheduleName(schedule)} has answered. The conversation is in your list${command}.`;
}

/** Asks the prompt in a new conversation. Returns why it has no answer, or undefined when it has one. */
async function answer(
  config: Config,
  prompt: string,
  o: { signal: AbortSignal; parts: RunParts; gaveUp: (held: HeldModel) => void; opened: (session: Session) => void },
): Promise<string | undefined> {
  const { log } = o.parts;
  const problem = config.configError ?? config.profileError ?? (await profileProblem(config));
  if (problem) return problem;
  const model = routeModel(config, config.models.chat);
  const only = withOneModel(config, model);
  const stopWaiting = waitForRoom(only, o.parts, { log, gaveUp: o.gaveUp });
  try {
    await beforeModelUse(model, o.signal);
    await readyModel(only, model, { log });
    const session = createSession({ config: only, mode: 'chat', cwd: homedir(), model, unattended: true });
    session.title = runTitle(prompt);
    o.opened(session);
    return await ask(session, prompt, o.signal, log);
  } finally {
    stopWaiting();
  }
}

/** Has the conversation answer the prompt. Returns why it has no answer, or undefined when it has one. */
async function ask(
  session: Session,
  prompt: string,
  signal: AbortSignal,
  log: RunParts['log'],
): Promise<string | undefined> {
  const { text, words } = await said(session, prompt);
  let ended: string | undefined;
  let lastNotice: string | undefined;
  let answered = false;
  let kept = 0;
  for await (const event of session.run(text, { ...words, signal, approve: async () => 'no' })) {
    // As each message is added, not only at the end: a run can be killed before it gets there.
    const count = session.conversation.view.messages.length;
    if (count !== kept) leaveToOwner(session);
    kept = count;
    if (event.type === 'assistant') answered ||= !!event.message.content.trim();
    if (event.type !== 'notice') continue;
    log(event.text);
    lastNotice = event.text;
    if (event.ends) ended ??= event.text;
  }
  return ended ?? (answered ? undefined : (lastNotice ?? 'The model gave no answer.'));
}

/**
 * What is sent. The prompt goes as it is: whoever wrote it isn't there to see what an `@file`, a `/command` or a `!run`
 * in it did, so all of them are only text, and stay so when the message is sent again (`unread`).
 */
async function said(session: Session, prompt: string) {
  if (!isBriefing(prompt)) return { text: prompt, words: { ownWords: prompt, unread: [...namedPaths(prompt)] } };
  // As in `quail today`: the answer comes from what the briefing gathers, with no search before it.
  if (session.grounding === 'always') session.grounding = 'auto';
  return { text: await briefingPrompt(session.config, session), words: { label: prompt.trim() } };
}

/** "What's on today, and what is due? · 26 Dec 2026": the runs of one schedule are told apart by their day. */
function runTitle(prompt: string, now = new Date()): string {
  const day = now.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
  return `${firstMessageTitle(prompt) ?? 'Scheduled run'} · ${day}`;
}

/**
 * Memory is made of what the owner says, and in this conversation nobody has said anything yet. Marked as read, what
 * is in it so far is never looked at, and what the owner adds when they go on with it is.
 */
function leaveToOwner(session: Session): void {
  setCapturedUpto(session.savedId ?? session.id, session.conversation.view.messages.length);
}

/** Why the server is not the one the owner's profile was made for, as every start of quail checks (enforceProfile). */
async function profileProblem(config: Config): Promise<string | undefined> {
  if (!config.profile || process.env.QUAIL_PROFILE_CHECK === '0') return undefined;
  const profile = loadProfile(config.profile);
  const wrong = profile ? failed(await checkProfile(profile, config.host)) : [];
  if (!wrong.length) return undefined;
  const what = wrong.map((check) => check.name).join(', ');
  return `The server doesn't match your profile "${config.profile}" (${what}). See what is wrong with \`quail profile check\`.`;
}
