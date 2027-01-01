import { basename } from 'node:path';
import type { MenuItemConstructorOptions } from 'electron';
import type { ConversationLists, ListedConversation } from '../src/engine/hub';
import { presenceStep } from '../src/initiative/moment';
import { noticeText } from '../src/interaction/assistant';
import { type AttentionCounts, notificationFor } from '../src/interaction/attention';
import { clipToWords } from '../src/interaction/describe';
import type { KeeperState, Presence } from '../src/keeper/types';
import { nameInOneLine } from '../src/util/text';
import type { DesktopCommand } from '../web/src/desktop';
import { asLabel } from './contextmenu';
import type { TrayGlyph } from './glyphs';
import type { AssistantAsked, Going, NoticeSaid } from './messages';

/**
 * The app's presence on the Mac beyond its windows: holding the Mac awake while a turn runs, the menu-bar icon and its
 * menu, and what goes to engine.log over sleep. electron/main.ts does what these say with powerSaveBlocker, Tray and
 * powerMonitor.
 */

/**
 * What the keep-awake lock does when the counts change: start holding the Mac awake when a turn runs in any
 * conversation, stop when none does, or nothing. It is `prevent-app-suspension`, so the display may still sleep.
 */
export function wakeLockStep(holding: boolean, running: number): 'start' | 'stop' | undefined {
  if (running > 0 && !holding) return 'start';
  if (running === 0 && holding) return 'stop';
  return undefined;
}

/** What the menu-bar icon shows: its glyph, the text beside it, its tooltip and its menu's status line. */
export interface TrayState {
  glyph: TrayGlyph;
  title: string;
  tooltip: string;
  status: string;
}

/**
 * The menu-bar icon for the counts across every conversation. Something waiting for you comes first, with its count
 * beside the icon; then a turn running; then a reply that was ready while Quail was in the background (`done`). While
 * the assistant records anything (the screen, a call) the glyph says so above all, and the tooltip too.
 */
export function trayState(counts: AttentionCounts, done: boolean, recording = false): TrayState {
  const glyph: TrayGlyph = counts.waiting > 0 ? 'needs' : counts.running > 0 ? 'busy' : done ? 'done' : 'idle';
  const summary = countWords(counts);
  const quiet = glyph === 'done' ? 'a reply is ready' : 'nothing running';
  return {
    glyph: recording ? 'recording' : glyph,
    title: counts.waiting > 0 ? String(counts.waiting) : '',
    tooltip: `Quail: ${recording ? 'recording · ' : ''}${summary || quiet}`,
    status: summary || quiet.charAt(0).toUpperCase() + quiet.slice(1),
  };
}

/** "2 running · 1 waiting", without a part that counts none; empty when both do. */
const countWords = ({ running, waiting }: AttentionCounts): string =>
  [...(running > 0 ? [`${running} running`] : []), ...(waiting > 0 ? [`${waiting} waiting`] : [])].join(' · ');

/** What an item in the menu-bar icon's menu asks for. */
export type TrayCommand =
  | 'show'
  | 'newConversation'
  | 'quit'
  | 'pauseAssistant'
  | 'resumeAssistant'
  /** Stop in the menu for an act that is held: it takes back that one act, as Stop in a notification does. */
  | { kind: 'stopHeld'; effect: number }
  | Extract<DesktopCommand, { kind: 'openConversation' }>;

/** What the menu-bar icon's menu shows, and so all that a new menu is built for. */
export interface TrayMenuState {
  /** The status line (menuStatus). */
  status: string;
  conversations: Readonly<ConversationLists>;
  /** Whether the menu offers to pause the assistant or to resume it (assistantItem); absent: neither. */
  assistant?: 'pause' | 'resume';
  /** What a standing yes holds, with Stop for each: a trusted one makes no notification, so this is where it is told. */
  going?: readonly Going[];
}

/** What the menu offers for the assistant as it stands: nothing while it is off, Resume while it is paused. */
export function assistantItem(state: KeeperState): TrayMenuState['assistant'] {
  if (state === 'off') return undefined;
  return state === 'paused' ? 'resume' : 'pause';
}

/** How many conversations each list in the menu names before "2 more…". */
const LISTED = 5;

/** How much of a title and of a folder's name an item has: enough to know it by, in a menu of a usual width. */
const TITLE_CHARS = 40;
const FOLDER_CHARS = 24;

/**
 * The menu's status line: how many conversations it lists as running and as waiting, or the icon's own `status` when it
 * lists neither. The icon counts turns, and the lists say more: a /compact holds a conversation and is no turn, and a
 * turn that waits for you is one row, under Waiting for you alone.
 */
export const menuStatus = (status: string, { waiting, running }: Readonly<ConversationLists>): string =>
  countWords({ running: running.length, waiting: waiting.length }) || status;

/**
 * The menu-bar icon's menu: the status line, what is held with Stop for each, the conversations that wait for you,
 * that run and that have a new reply, then Show Quail, New Conversation, Pause or Resume the Assistant while it is on, and Quit Quail.
 */
export function trayMenu(
  { status, conversations, assistant, going = [] }: TrayMenuState,
  home: string,
  send: (c: TrayCommand) => void,
  now = Date.now(),
): MenuItemConstructorOptions[] {
  const { waiting, running, unseen } = conversations;
  const pauseOrResume: MenuItemConstructorOptions[] =
    assistant === 'pause'
      ? [{ label: 'Pause the Assistant', click: () => send('pauseAssistant') }]
      : assistant === 'resume'
        ? [{ label: 'Resume the Assistant', click: () => send('resumeAssistant') }]
        : [];
  return [
    { label: status, enabled: false },
    ...goingItems(going, send, now),
    ...listItems('Waiting for you', waiting, home, send),
    ...listItems('Running', running, home, send),
    ...listItems('New reply', unseen, home, send),
    { type: 'separator' },
    { label: 'Show Quail', click: () => send('show') },
    { label: 'New Conversation', click: () => send('newConversation') },
    { type: 'separator' },
    ...pauseOrResume,
    { label: 'Quit Quail', click: () => send('quit') },
  ];
}

/**
 * A button of an assistant notification. Stop takes back what is held; Open brings Quail forward; Later and Not this
 * kind make quail quieter about one thing it said by itself. None of them allows anything.
 */
export type NoticeButton = 'Stop' | 'Open' | 'Later' | 'Not this kind';

/** An assistant notification as macOS is to show it. `stop` is the act its Stop button takes back. */
export interface AssistantNotification {
  title: string;
  body: string;
  /** Without sound, as the gate said. */
  silent: boolean;
  buttons: NoticeButton[];
  stop?: number;
  /** The nudge Later and Not this kind are about. */
  nudge?: number;
  /** macOS's name for it (`nudge-31`): the next one of that name takes its place, after Later. */
  id?: string;
  /** Its row of `notices`, which the engine is told was shown or not. */
  row?: number;
}

/**
 * What a notice of the assistant's looks like (01-core.md, 16.7; spec-initiative 11.5): its words come from noticeText,
 * which names nothing without `details`. Only what is held has Stop; a nudge has Later and Not this kind, and a click
 * on it opens Quail; every other one has Open, which is also what a click on it does. Several nudges that went up as
 * one have only Open: a press on them would not say which one it was about.
 */
export function assistantNotification({ notice, details, way, row }: NoticeSaid): AssistantNotification {
  const { title, body } = noticeText(notice, details);
  const silent = way !== 'sound';
  if (notice.what === 'held') return { title, body, silent, buttons: ['Stop', 'Open'], stop: notice.effect, row };
  if (notice.what === 'nudge' && !notice.more) {
    // A newer word on what the owner was just told goes up in the place of that notification.
    const { nudge, replaces } = notice;
    return { title, body, silent, buttons: ['Later', 'Not this kind'], nudge, id: `nudge-${replaces ?? nudge}`, row };
  }
  return { title, body, silent, buttons: ['Open'], row };
}

/**
 * What says that a Stop didn't stop it: it had gone out already, or the engine couldn't be reached. It names nothing,
 * since what it is about could show on a locked screen, and Open shows where to look.
 */
export const STOP_FAILED: Readonly<AssistantNotification> = {
  title: "Quail couldn't stop it",
  body: 'It may have gone out already. Look at it on the Assistant page.',
  silent: false,
  buttons: ['Open'],
};

/** What macOS says of the owner: powerMonitor.getSystemIdleState and getSystemIdleTime. */
export interface IdleReading {
  state: 'active' | 'idle' | 'locked' | 'unknown';
  seconds: number;
}

/**
 * Where the owner is, as the engine was told (01-core.md, 12.1): each change is told once, and nothing while the
 * assistant is off. Whatever can't be told for sure is locked, since a hold runs out only while somebody could stop it:
 * a state macOS can't say, an idle time that is no number, and the moment the screen locks or the Mac goes to sleep,
 * which the next look would see only a second later or after the wake. It starts as an engine does, taking the owner
 * for locked, so the first reading at the Mac is somebody who came back (`back`): a hold that came due before it starts
 * again rather than going out the moment they arrive.
 */
export class OwnerWhereabouts {
  private told: Presence = { state: 'locked', since: 0 };

  /** A reading of macOS's: what to tell the engine, or undefined when that is nothing new. */
  look(on: boolean, { state, seconds }: IdleReading, now: number): Presence | undefined {
    if (!on) return this.forget(now);
    const locked = state === 'locked' || state === 'unknown' || !Number.isFinite(seconds);
    return this.step(presenceStep(this.told, locked ? 0 : seconds * 1000, locked, now));
  }

  /** The screen locked, or the Mac goes to sleep. */
  locked(on: boolean, now: number): Presence | undefined {
    return on ? this.step(presenceStep(this.told, 0, true, now)) : undefined;
  }

  /** A new engine, or none: it takes the owner for locked, as this does from now, and the next reading is told whole. */
  forget(now: number): undefined {
    this.told = { state: 'locked', since: now };
    return undefined;
  }

  private step(next: Presence): Presence | undefined {
    if (next === this.told) return undefined;
    this.told = next;
    return next;
  }
}

/**
 * What a press on a notification does: Stop asks the engine to take back the one act it names, which can only stop
 * something; Later and Not this kind ask it to be quieter about the one nudge it names; Open and a click on the
 * notification itself only bring Quail forward. A button it doesn't have does nothing.
 */
export function noticePressed(
  shown: AssistantNotification,
  pressed: number | 'click',
): { tell: AssistantAsked } | 'open' | undefined {
  const button = pressed === 'click' ? 'Open' : shown.buttons[pressed];
  if (button === 'Open') return 'open';
  if (button === 'Stop' && shown.stop !== undefined)
    return { tell: { type: 'assistant', do: 'takeBack', id: shown.stop } };
  const reaction = button === 'Later' ? 'later' : button === 'Not this kind' ? 'quiet' : undefined;
  if (!reaction || shown.nudge === undefined) return undefined;
  return { tell: { type: 'assistant', do: 'react', id: shown.nudge, reaction } };
}

/**
 * What goes out unless the owner stops it: `Going out at 14:32` and Stop under it, for each. It names nothing, as a
 * notification doesn't: the page says what it is.
 */
function goingItems(
  going: readonly Going[],
  send: (c: TrayCommand) => void,
  now: number,
): MenuItemConstructorOptions[] {
  if (going.length === 0) return [];
  return [
    { type: 'separator' },
    ...going.flatMap(({ effect, due }): MenuItemConstructorOptions[] => [
      {
        label: due <= now - 60_000 ? 'Goes out as soon as Quail can' : `Going out at ${clockAt(due, now)}`,
        enabled: false,
      },
      { label: 'Stop', click: () => send({ kind: 'stopHeld', effect }) },
    ]),
  ];
}

const two = (n: number) => String(n).padStart(2, '0');

/** `14:32`, and the day too when it isn't today's. */
function clockAt(at: number, now: number): string {
  const then = new Date(at);
  const time = `${two(then.getHours())}:${two(then.getMinutes())}`;
  if (then.toDateString() === new Date(now).toDateString()) return time;
  return `${time} on ${then.toLocaleDateString('en-GB', { day: 'numeric', month: 'long' })}`;
}

/** One list under its heading, each item opening its conversation; none is no heading either. */
function listItems(
  heading: string,
  list: ListedConversation[],
  home: string,
  send: (c: TrayCommand) => void,
): MenuItemConstructorOptions[] {
  if (list.length === 0) return [];
  const more = list.length - LISTED;
  return [
    { type: 'separator' },
    { label: heading, type: 'header' },
    ...list.slice(0, LISTED).map((c) => ({
      label: conversationLabel(c, home),
      click: () => send({ kind: 'openConversation', sessionId: c.sessionId }),
    })),
    ...(more > 0 ? [{ label: `${more} more…`, click: () => send('show') }] : []),
  ];
}

/** A conversation's title and its folder's name, which the home folder has none of worth naming: "Fix it · quail". */
function conversationLabel({ title, cwd }: ListedConversation, home: string): string {
  // On one line first, so that what is cut is what would show.
  const words = nameInOneLine((title ?? '').replace(/\s+/g, ' ').trim()) || 'Untitled conversation';
  const folder = cwd.replace(/\/+$/, '') === home ? '' : nameInOneLine(basename(cwd));
  return [clipToWords(words, TITLE_CHARS), ...(folder ? [clipToWords(folder, FOLDER_CHARS)] : [])]
    .map(asLabel)
    .join(' · ');
}

/** The title of the notification for a reply that is ready, which is what marks the menu-bar icon done. */
const DONE_TITLE = notificationFor({ kind: 'done' }, '').title;

/** Something that changes whether a reply is ready: a notification Attention raised, or the app coming to the front. */
export type DoneEvent = { kind: 'notice'; title: string; appFocused: boolean } | { kind: 'focus' };

/**
 * Whether the menu-bar icon shows a reply ready after `event`. A reply's notification while the app isn't focused
 * marks it; focusing the app clears it, since you are back and the window shows where.
 */
export function doneStep(done: boolean, event: DoneEvent): boolean {
  if (event.kind === 'focus') return false;
  return done || (event.title === DONE_TITLE && !event.appFocused);
}

/**
 * The engine.log line for the Mac going to sleep, written only while a turn runs, so a turn that stopped or slowed
 * over sleep can be explained; undefined when nothing runs.
 */
export function suspendNote(running: number, at: Date): string | undefined {
  if (running === 0) return undefined;
  const turns = running === 1 ? '1 turn was' : `${running} turns were`;
  return `--- ${at.toISOString()} The Mac went to sleep while ${turns} running.\n`;
}
