import { Box, Text } from 'ink';
import type { Session } from '../agent/session';
import { tildify } from '../util/format';
import { displayText } from '../util/text';
import { headerParts, WORDMARK } from './barlayout';
import { theme } from './theme';

/** Shown in place of the title until the first message names the conversation. */
export const UNTITLED = 'new conversation';

/** The branch as the header shows it: the worktree's branch or the checkout's, and how many files have changed. */
export function branchLabel(s: Pick<Session, 'gitBranch' | 'worktree' | 'gitChanges'>): string {
  const branch = s.worktree?.branch ?? s.gitBranch;
  if (!branch) return '';
  const name = displayText(branch);
  return s.gitChanges ? `⎇ ${name}  ±${s.gitChanges}` : `⎇ ${name}`;
}

/**
 * The fullscreen title bar, pinned to the top row: the wordmark, the conversation's title, and on the right the
 * folder and branch. Everything comes from the session as it stands (the branch and change count from the snapshot
 * taken each turn), so drawing it runs nothing.
 */
export function Header({ session, columns }: { session: Session; columns: number }) {
  const titled = !!session.title;
  const p = headerParts({
    title: displayText(session.title ?? '') || UNTITLED,
    folder: displayText(tildify(session.cwd)),
    branch: branchLabel(session),
    width: Math.max(0, columns - 4),
  });
  return (
    <Box paddingX={2} backgroundColor={theme.bar} justifyContent="space-between" flexShrink={0}>
      <Box gap={3} flexShrink={0}>
        <Text color={theme.accent} bold>
          {WORDMARK}
        </Text>
        {p.title ? <Text color={titled ? theme.text : theme.faint}>{p.title}</Text> : null}
      </Box>
      <Box gap={3} flexShrink={0}>
        {p.folder ? <Text color={theme.muted}>{p.folder}</Text> : null}
        {p.branch ? <Text color={session.worktree ? theme.accent : theme.buffText}>{p.branch}</Text> : null}
      </Box>
    </Box>
  );
}
