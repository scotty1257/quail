import { Box, Text, useInput } from 'ink';
import { useRef, useState } from 'react';
import type { ApprovalAnswer, ApprovalRequest } from '../agent/session';
import { TextInput } from './input';
import { questionAction, questionHint, questionRows } from './questionbox';
import { theme } from './theme';
import { canAnswerApproval } from './typeahead';

/** What the box holds for one request: when it appeared, the selected row, and whether the text box is open. */
interface BoxState {
  req: ApprovalRequest;
  at: number;
  sel: number;
  typing: boolean;
}

const opened = (req: ApprovalRequest): BoxState => ({ req, at: Date.now(), sel: 0, typing: false });

/**
 * The box for a question the model asks with ask_user: the question as its title, a numbered row for each option and
 * one for "Something else", which opens a text box. It is drawn where the approval box is, since a question rides
 * the approval route, and answers through the same callback: `{ pick: n }` for an option, `{ feedback: text }` for
 * the user's own words and 'no' for Esc, which skips the question (the model is told nobody picked and carries on).
 *
 * It answers to none of an approval's own keys (y, n, e), and nothing but the user's choice may answer it: see
 * autoAnswersWaiting for shift+tab.
 */
export function Question({ req, onAnswer }: { req: ApprovalRequest; onAnswer: (a: ApprovalAnswer) => void }) {
  // Held in a ref and read by the key handler, not from the last render: keys that arrive in one read (↓ ↓ enter)
  // are handled before the box is drawn again, and each must see where the one before it left the cursor. It is
  // kept with its request, so a question that takes another's place starts on its first row, with its own moment of
  // appearing (keys typed ahead of it must not answer it).
  const box = useRef<BoxState>(opened(req));
  if (box.current.req !== req) box.current = opened(req);
  const [, redraw] = useState(0);
  const show = (next: { sel: number; typing: boolean }) => {
    box.current = { ...box.current, ...next };
    redraw((n) => n + 1);
  };
  const { sel, typing } = box.current;
  const question = req.question;

  useInput(
    (input, key) => {
      const now = box.current;
      // The text box may have opened on a key from this same read; what follows it is not for the list.
      if (!question || now.typing) return;
      const action = questionAction(input, key, now.sel, question);
      if (!action) return;
      if ('move' in action) return show({ sel: action.move, typing: false });
      if (!canAnswerApproval(key, Date.now() - now.at)) return;
      if ('pick' in action) onAnswer({ pick: action.pick });
      else if ('other' in action) show({ sel: question.options.length, typing: true });
      else onAnswer('no');
    },
    { isActive: !!question && !typing },
  );

  // Esc in the text box goes back to the list; a second Esc there skips the question.
  useInput(
    (_input, key) => {
      if (key.escape) show({ sel: box.current.sel, typing: false });
    },
    { isActive: typing },
  );

  if (!question) return null;
  return (
    <Box
      flexDirection="column"
      backgroundColor={theme.panel}
      paddingX={1}
      paddingY={1}
      marginBottom={1}
      borderStyle="bold"
      borderTop={false}
      borderRight={false}
      borderBottom={false}
      borderLeftColor={theme.accent}
    >
      <Text bold color={theme.accent}>
        {question.text}
      </Text>
      {questionRows(question).map((row, k) => (
        <Box key={k}>
          {/* The cursor and number keep their width, so a long option wraps under its own first word. */}
          <Box flexShrink={0}>
            <Text color={k === sel ? theme.accent : theme.faint}>{k === sel ? '❯ ' : '  '}</Text>
            <Text color={k === sel && !typing ? theme.cream : theme.muted}>{k + 1}. </Text>
          </Box>
          <Text color={k === sel && !typing ? theme.cream : theme.muted}>{row}</Text>
        </Box>
      ))}
      {typing ? (
        <Box flexDirection="column">
          <Text color={theme.muted}>Type your answer, then press enter (esc to go back)</Text>
          {/* The text box sends nothing for an empty line, so an empty answer leaves it open. */}
          <TextInput active onSubmit={(text) => onAnswer({ feedback: text.trim() })} placeholder="your answer" />
        </Box>
      ) : (
        <Text color={theme.faint}>{questionHint(question)}</Text>
      )}
    </Box>
  );
}
