import { z } from 'zod';
import type { InboxItem } from '../keeper/types';
import { type Nudge, readNudge } from '../store/nudges';

/**
 * A press of Draft an answer, as the look it asked for finds it (docs/superpowers/specs/2026-12-27-assistant/
 * spec-initiative.md, 5.4). It is a row of the inbox that only the desk writes, among those that woke the job: so it
 * outlives a crash, and the look has another cause than the one that made the line.
 */

export const DRAFT_PRESSED = 'nudge.draft';
const PRESSED = z.object({ nudge: z.int() });

/** What stands on the button. */
export function draftButton({ key, kind }: Pick<Nudge, 'key' | 'kind'>): string {
  if (key.startsWith('old|')) return 'Prepare an answer';
  return kind === 'follow' ? 'Draft a follow-up' : 'Draft an answer';
}

const isPress = ({ source, kind }: InboxItem): boolean => source === 'quail' && kind === DRAFT_PRESSED;

/** Whether the owner pressed for this look and waits for what it drafts. */
export const isPressed = (woke: readonly InboxItem[]): boolean => woke.some(isPress);

/** The lines the owner pressed it on, as they are now. */
export const pressedIn = (woke: readonly InboxItem[]): Nudge[] =>
  woke.filter(isPress).flatMap(({ data }) => {
    const press = PRESSED.safeParse(data).data;
    return (press && readNudge(press.nudge)) ?? [];
  });
