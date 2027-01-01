import { z } from 'zod';
import type { InboxItem } from '../keeper/types';
import { getDb } from '../store/db';
import { type Nudge, readNudge } from '../store/nudges';

/**
 * A press of Draft an answer, as the look it asked for finds it (docs/superpowers/specs/2026-12-27-assistant/
 * spec-initiative.md, 5.4). It is a row of the inbox that only the desk writes, among those that woke the job: so it
 * outlives a crash, and the look has another cause than the one that made the line.
 */

export const DRAFT_PRESSED = 'nudge.draft';
/** The owner had quail read no more mail from somebody, and the look goes into what others wrote there (unread.ts). */
export const LOOK_AGAIN = 'nudge.unread';
const PRESSED = z.object({ nudge: z.int() });

/** What stands on the button. */
export function draftButton({ key, kind }: Pick<Nudge, 'key' | 'kind'>): string {
  if (key.startsWith('old|')) return 'Prepare an answer';
  return kind === 'follow' ? 'Draft a follow-up' : 'Draft an answer';
}

const isPress = ({ source, kind }: InboxItem): boolean => source === 'quail' && kind === DRAFT_PRESSED;

/** Whether the owner pressed for this look: then it may read what no other does. */
export const isPressed = (woke: readonly InboxItem[]): boolean => woke.some(isPress);

/** The lines the owner pressed it on, as they are now. */
export const pressedIn = (woke: readonly InboxItem[]): Nudge[] =>
  woke.filter(isPress).flatMap(({ data }) => {
    const press = PRESSED.safeParse(data).data;
    return (press && readNudge(press.nudge)) ?? [];
  });

/** The mails behind the lines the owner pressed it on. */
export const pressedMails = (woke: readonly InboxItem[]): ReadonlySet<number> =>
  new Set(pressedIn(woke).flatMap((n) => n.woke));

/**
 * Whether the owner waits for all that this look is about. A mail that came after the press can be among what woke it,
 * from anyone: nobody pressed for that, so what is said then is weighed like anything else.
 */
export function isAskedFor(woke: readonly InboxItem[]): boolean {
  const pressed = pressedMails(woke);
  return isPressed(woke) && woke.every(({ id, source }) => source !== 'mail' || pressed.has(id));
}

const isEmptied = ({ id }: Nudge): boolean =>
  getDb().prepare("SELECT 1 FROM nudges WHERE id = ? AND state = 'ended' AND trimmed IS NOT NULL").get(id) !==
  undefined;

/** The lines the owner pressed it on that stand for their mails still, so that no other line is written for those. */
export const pressedThere = (woke: readonly InboxItem[]): Nudge[] => pressedIn(woke).filter((n) => !isEmptied(n));

/** Whether the line of these mails went for what somebody else wrote, so each that can't be looked into gets one anew. */
export const isLookAgain = (woke: readonly InboxItem[]): boolean =>
  woke.some(({ source, kind }) => source === 'quail' && kind === LOOK_AGAIN) || pressedIn(woke).some(isEmptied);
