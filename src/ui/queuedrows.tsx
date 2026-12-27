import { Box, Text } from 'ink';
import type { Readying } from './followups';
import { displayWidth, truncateEnd } from './graphemes';
import { detab } from './markdown';
import { theme } from './theme';

/** Why the oldest one hasn't started though quail is idle, in full and for a narrow window. */
const WHY: Record<NonNullable<Readying['waitsFor']>, [string, string]> = {
  images: ['asking if the model sees images', 'checking'],
  command: ['preparing the command', 'preparing'],
  hooks: ['running your hooks', 'hooks'],
};
const QUEUED = 'queued';
/** The oldest was sent into the running turn. */
const GOES_IN = ['goes in after this step', 'goes in next'] as const;
/** The key that sends the oldest into the running turn, in full and for a narrow window. */
const SEND_IN = ['enter to send it now', 'enter to send'] as const;
/** The same where a second Enter soon after the first may be one held down, for all quail knows. */
const PAUSE_AND_SEND_IN = ['pause, then enter to send it now', 'pause, then enter'] as const;
/** Fewer columns than this say nothing of a message. */
const LABEL_LEAST_WIDTH = 12;

/** What the prompt shows of the messages and commands that wait (FollowupQueue). */
export interface Queued {
  /** One line for each, the oldest first. */
  labels: string[];
  /** What the oldest waits for, besides its turn. */
  waitsFor?: Readying['waitsFor'];
  /** Whether the oldest `can` be sent into the running turn, or was `asked` for (FollowupQueue.goesIn). */
  goesIn?: 'can' | 'asked';
  /** An Enter to send it in would not count now: it comes too soon after the last (countsQuickPresses). */
  pause?: boolean;
  /** The oldest is sent again (/retry, /edit) or was picked from the list of actions: Esc gives no text back to edit. */
  again?: boolean;
}

/**
 * The messages that wait, over the prompt box: the newest `shown` of them (abovePrompt) with a row each, under a row
 * that counts them all when that isn't every one. `waitsFor` is for a quail that would be idle but for the oldest:
 * that one says why it hasn't gone, and Esc takes it back (`again`: it only stops it). `goesIn` is for the time a turn
 * runs: the oldest says how to send it in (`pause`: and what makes the key count), and then that it goes.
 */
export function QueuedRows({
  labels,
  waitsFor,
  goesIn,
  pause,
  again,
  shown,
  width,
}: Queued & { shown: number; width: number }) {
  const esc = again ? 'esc to cancel' : 'esc to edit';
  const hidden = labels.length - shown;
  const ofOldest = waitsFor
    ? `${WHY[waitsFor][0]} · ${esc}`
    : goesIn &&
      { can: `${pause ? 'pause, then ' : ''}enter to send the first now`, asked: `the first ${GOES_IN[0]}` }[goesIn];
  /** What a row can say, the fullest first: why it waits, and the keys that do something with it. */
  const formsOf = (i: number): RowForm[] => {
    const newest = i === labels.length - 1 ? '↑ to edit' : '';
    if (i > 0) return [[QUEUED, newest]];
    if (waitsFor) return WHY[waitsFor].map((why) => [why, esc]);
    if (goesIn === 'asked') return GOES_IN.map((why) => [why, newest]);
    const send: readonly string[] = goesIn !== 'can' ? [] : pause ? PAUSE_AND_SEND_IN : SEND_IN;
    return [...send.map((key): RowForm => [QUEUED, [key, newest].filter(Boolean).join(' · ')]), [QUEUED, newest]];
  };
  return (
    <>
      {hidden > 0 ? (
        <Text color={theme.faint} wrap="truncate-end">
          {[`⧗ ${labels.length} queued`, ofOldest].filter(Boolean).join(' · ')}
        </Text>
      ) : null}
      {labels.slice(hidden).map((label, i) => {
        const { lead, text, keys } = queuedRow(label, formsOf(hidden + i), width);
        return (
          <Box key={hidden + i}>
            <Text color={theme.faint}>{lead}</Text>
            <Text color={theme.muted}>{text}</Text>
            <Text color={theme.faint}>{keys}</Text>
          </Box>
        );
      })}
    </>
  );
}

/** Why a message waits, and the keys that do something with it, if any. */
type RowForm = readonly [why: string, keys: string];

/**
 * What waits, as one row of at most `width` columns: why it waits, its first words, and its keys. It takes the first of
 * the `forms` that leaves room for a few of those words, else the last.
 */
export function queuedRow(label: string, forms: readonly RowForm[], width: number) {
  const rows = forms.map(([why, key]) => {
    const [lead, keys] = [`⧗ ${why}: `, key && ` · ${key}`];
    return { lead, keys, room: width - displayWidth(lead + keys) };
  });
  const { lead, keys, room } = rows.find((r) => r.room >= LABEL_LEAST_WIDTH) ?? rows[rows.length - 1];
  const oneLine = detab(label).replace(/\s*\n\s*/g, ' ⏎ ');
  return { lead, text: truncateEnd(oneLine, Math.max(1, room)), keys };
}
