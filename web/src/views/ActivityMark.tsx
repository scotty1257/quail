import type { ReactNode } from 'react';
import type { ChatActivity } from '../live';

/** What each mark says to a pointer and, after the title, to a screen reader. */
export const ACTIVITY_TEXT: Record<ChatActivity, string> = {
  running: 'Running',
  waiting: 'Waiting for you',
  unseen: 'New reply',
};

/**
 * A conversation's mark in a list: an open ring that turns while it runs, a filled diamond while it waits for you,
 * and a dot for a reply that was not seen, whose title is bold too. The shapes differ, so neither the colour nor the
 * motion has to be seen to tell them apart.
 */
export function ActivityMark({ activity }: { activity: ChatActivity }): ReactNode {
  return (
    <span className="shell-recent-mark" data-activity={activity} title={ACTIVITY_TEXT[activity]}>
      <span className="sr-only">{ACTIVITY_TEXT[activity]}</span>
    </span>
  );
}
