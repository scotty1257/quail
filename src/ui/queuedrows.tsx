import { Box, Text } from 'ink';
import { displayWidth, truncateEnd } from './graphemes';
import { theme } from './theme';

/** Why the oldest message hasn't started though quail is idle, in full and for a narrow window. */
const ASKING = ['asking if the model sees images: ', 'checking: '];
/** Fewer columns than this say nothing of a message. */
const LABEL_LEAST_WIDTH = 12;

/** What the prompt shows of the messages that wait (FollowupQueue). */
export interface Queued {
  /** One line for each, the oldest first. */
  labels: string[];
  /** The oldest waits for the model's server to say whether the model sees images. */
  asking: boolean;
}

/**
 * The messages that wait, over the prompt box: the newest `shown` of them (abovePrompt) with a row each, under a row
 * that counts them all when that isn't every one. `asking` is for a quail that would be idle but for the server's
 * answer: the message says why it hasn't gone, and Esc takes it back.
 */
export function QueuedRows({ labels, asking, shown, width }: Queued & { shown: number; width: number }) {
  const hidden = labels.length - shown;
  return (
    <>
      {hidden > 0 ? (
        <Text color={theme.faint} wrap="truncate-end">
          {`⧗ ${labels.length} queued${asking ? ' · asking if the model sees images · esc to edit' : ''}`}
        </Text>
      ) : null}
      {labels.slice(hidden).map((label, i) => {
        const isAsking = asking && hidden + i === 0;
        const isNewest = hidden + i === labels.length - 1;
        const { lead, text, keys } = queuedRow(label, { isAsking, isNewest, width });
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

/** A waiting message as one row of at most `width` columns: why it waits, its first words, and the key that edits it. */
export function queuedRow(label: string, o: { isAsking: boolean; isNewest: boolean; width: number }) {
  const keys = o.isAsking ? ' · esc to edit' : o.isNewest ? ' · ↑ to edit' : '';
  const room = (lead: string) => o.width - displayWidth(`⧗ ${lead}${keys}`);
  const [why, brief] = o.isAsking ? ASKING : ['queued: ', 'queued: '];
  const lead = room(why) >= LABEL_LEAST_WIDTH ? why : brief;
  const oneLine = label.replace(/\s*\n\s*/g, ' ⏎ ');
  return { lead: `⧗ ${lead}`, text: truncateEnd(oneLine, Math.max(1, room(lead))), keys };
}
