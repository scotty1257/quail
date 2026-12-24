import { Box, Text } from 'ink';
import type { Readying } from './followups';
import { displayWidth, truncateEnd } from './graphemes';
import { theme } from './theme';

/** Why the oldest one hasn't started though quail is idle, in full and for a narrow window. */
const WHY: Record<Readying['waitsFor'], [string, string]> = {
  images: ['asking if the model sees images', 'checking'],
  command: ['preparing the command', 'preparing'],
};
/** Fewer columns than this say nothing of a message. */
const LABEL_LEAST_WIDTH = 12;

/** What the prompt shows of the messages and commands that wait (FollowupQueue). */
export interface Queued {
  /** One line for each, the oldest first. */
  labels: string[];
  /** What the oldest waits for, besides its turn. */
  waitsFor?: Readying['waitsFor'];
}

/**
 * The messages that wait, over the prompt box: the newest `shown` of them (abovePrompt) with a row each, under a row
 * that counts them all when that isn't every one. `waitsFor` is for a quail that would be idle but for the oldest:
 * that one says why it hasn't gone, and Esc takes it back.
 */
export function QueuedRows({ labels, waitsFor, shown, width }: Queued & { shown: number; width: number }) {
  const hidden = labels.length - shown;
  return (
    <>
      {hidden > 0 ? (
        <Text color={theme.faint} wrap="truncate-end">
          {`⧗ ${labels.length} queued${waitsFor ? ` · ${WHY[waitsFor][0]} · esc to edit` : ''}`}
        </Text>
      ) : null}
      {labels.slice(hidden).map((label, i) => {
        const first = hidden + i === 0 ? waitsFor : undefined;
        const isNewest = hidden + i === labels.length - 1;
        const { lead, text, keys } = queuedRow(label, { waitsFor: first, isNewest, width });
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

/** What waits, as one row of at most `width` columns: why it waits, its first words, and the key that edits it. */
export function queuedRow(
  label: string,
  o: { waitsFor: Readying['waitsFor'] | undefined; isNewest: boolean; width: number },
) {
  const keys = o.waitsFor ? ' · esc to edit' : o.isNewest ? ' · ↑ to edit' : '';
  const room = (lead: string) => o.width - displayWidth(`⧗ ${lead}${keys}`);
  const [why, brief] = (o.waitsFor ? WHY[o.waitsFor] : ['queued', 'queued']).map((words) => `${words}: `);
  const lead = room(why) >= LABEL_LEAST_WIDTH ? why : brief;
  const oneLine = label.replace(/\s*\n\s*/g, ' ⏎ ');
  return { lead: `⧗ ${lead}`, text: truncateEnd(oneLine, Math.max(1, room(lead))), keys };
}
