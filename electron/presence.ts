import { basename } from 'node:path';
import type { MenuItemConstructorOptions } from 'electron';
import type { ConversationLists, ListedConversation } from '../src/engine/hub';
import { type AttentionCounts, notificationFor } from '../src/interaction/attention';
import { clipToWords } from '../src/interaction/describe';
import { nameInOneLine } from '../src/util/text';
import type { DesktopCommand } from '../web/src/desktop';
import { asLabel } from './contextmenu';
import type { TrayGlyph } from './glyphs';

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
 * beside the icon; then a turn running; then a reply that was ready while Quail was in the background (`done`).
 */
export function trayState(counts: AttentionCounts, done: boolean): TrayState {
  const parts = [
    ...(counts.running > 0 ? [`${counts.running} running`] : []),
    ...(counts.waiting > 0 ? [`${counts.waiting} waiting`] : []),
  ];
  const glyph: TrayGlyph = counts.waiting > 0 ? 'needs' : counts.running > 0 ? 'busy' : done ? 'done' : 'idle';
  const summary = parts.join(' · ');
  const quiet = glyph === 'done' ? 'a reply is ready' : 'nothing running';
  return {
    glyph,
    title: counts.waiting > 0 ? String(counts.waiting) : '',
    tooltip: `Quail: ${summary || quiet}`,
    status: summary || quiet.charAt(0).toUpperCase() + quiet.slice(1),
  };
}

/** What an item in the menu-bar icon's menu asks for. */
export type TrayCommand = 'show' | 'newConversation' | 'quit' | Extract<DesktopCommand, { kind: 'openConversation' }>;

/** What the menu-bar icon's menu shows, and so all that a new menu is built for. */
export interface TrayMenuState {
  status: TrayState['status'];
  conversations: Readonly<ConversationLists>;
}

/** How many conversations each list in the menu names before "2 more…". */
const LISTED = 5;

/** How much of a title and of a folder's name an item has: enough to know it by, in a menu of a usual width. */
const TITLE_CHARS = 40;
const FOLDER_CHARS = 24;

/** The status line for the counts when no turn runs, nothing waits and no reply is ready (trayState). */
const NOTHING_RUNS = 'Nothing running';

/**
 * The menu-bar icon's menu: the status line, the conversations that wait for you, that run and that have a new reply,
 * then Show Quail, New Conversation and Quit Quail. The line counts turns, and the lists also have a conversation that
 * something else holds (/compact): above one, the line does not say that nothing runs.
 */
export function trayMenu(
  { status, conversations }: TrayMenuState,
  home: string,
  send: (c: TrayCommand) => void,
): MenuItemConstructorOptions[] {
  const { waiting, running, unseen } = conversations;
  const isWrong = status === NOTHING_RUNS && waiting.length + running.length > 0;
  return [
    ...(isWrong ? [] : [{ label: status, enabled: false }]),
    ...listItems('Waiting for you', waiting, home, send),
    ...listItems('Running', running, home, send),
    ...listItems('New reply', unseen, home, send),
    { type: 'separator' },
    { label: 'Show Quail', click: () => send('show') },
    { label: 'New Conversation', click: () => send('newConversation') },
    { type: 'separator' },
    { label: 'Quit Quail', click: () => send('quit') },
  ];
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

/** Whether a conversation still waits, runs or has a new reply. */
export function isListed({ waiting, running, unseen }: Readonly<ConversationLists>, sessionId: string): boolean {
  return [waiting, running, unseen].some((list) => list.some((c) => c.sessionId === sessionId));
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
