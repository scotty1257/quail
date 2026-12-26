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
const QUEUED = ['queued', 'queued'] as const;
/** Fewer columns than this say nothing of a message. */
const LABEL_LEAST_WIDTH = 12;

/** What the prompt shows of the messages and commands that wait (FollowupQueue). */
export interface Queued {
  /** One line for each, the oldest first. */
  labels: string[];
  /** What the oldest waits for, besides its turn. */
  waitsFor?: Readying['waitsFor'];
  /** The oldest is sent again (/retry, /edit) or was picked from the list of actions: Esc gives no text back to edit. */
  again?: boolean;
}

/**
 * The messages that wait, over the prompt box: the newest `shown` of them (abovePrompt) with a row each, under a row
 * that counts them all when that isn't every one. `waitsFor` is for a quail that would be idle but for the oldest:
 * that one says why it hasn't gone, and Esc takes it back (`again`: it only stops it).
 */
export function QueuedRows({ labels, waitsFor, again, shown, width }: Queued & { shown: number; width: number }) {
  const esc = again ? 'esc to cancel' : 'esc to edit';
  const hidden = labels.length - shown;
  return (
    <>
      {hidden > 0 ? (
        <Text color={theme.faint} wrap="truncate-end">
          {`⧗ ${labels.length} queued${waitsFor ? ` · ${WHY[waitsFor][0]} · ${esc}` : ''}`}
        </Text>
      ) : null}
      {labels.slice(hidden).map((label, i) => {
        const isReadying = !!waitsFor && hidden + i === 0;
        const isNewest = hidden + i === labels.length - 1;
        const why = isReadying ? WHY[waitsFor] : QUEUED;
        const { lead, text, keys } = queuedRow(label, why, isReadying ? esc : isNewest ? '↑ to edit' : '', width);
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

/** What waits, as one row of at most `width` columns: why it waits, in full or briefly, its first words, and a key. */
export function queuedRow(label: string, [why, brief]: readonly [string, string], key: string, width: number) {
  const keys = key && ` · ${key}`;
  const room = (words: string) => width - displayWidth(`⧗ ${words}: ${keys}`);
  const words = room(why) >= LABEL_LEAST_WIDTH ? why : brief;
  const oneLine = detab(label).replace(/\s*\n\s*/g, ' ⏎ ');
  return { lead: `⧗ ${words}: `, text: truncateEnd(oneLine, Math.max(1, room(words))), keys };
}
