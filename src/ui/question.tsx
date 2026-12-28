import { Box, type Key, Text } from 'ink';
import { useRef, useState } from 'react';
import type { ApprovalAnswer, ApprovalRequest } from '../agent/session';
import { TextInput } from './input';
import { keyHeardBefore, pressesSoFar, useAnswerKeys, useKeyInput, useShownFor } from './keyinput';
import {
  isRowCut,
  keysInRead,
  NO_TICKS,
  questionAction,
  questionHint,
  questionLayout,
  type Ticks,
  tickMark,
  ticksAnswer,
  toggled,
  typeHint,
  withWords,
} from './questionbox';
import { theme } from './theme';
import { canAnswerApproval } from './typeahead';
import { PANEL_EDGE } from './viewport';

/**
 * What the box holds for one request: its list as it last appeared (the box itself, or the list again after the text
 * box closed), the selected row, whether the text box is open, and what is ticked where several options can be.
 */
interface BoxState {
  req: ApprovalRequest;
  /** A new object each time the list appears, for useShownFor. */
  list: object;
  sel: number;
  typing: boolean;
  ticks: Ticks;
  /** The key that ticked or unticked a row last, and which press that was (pressesSoFar). */
  tickedBy?: { input: string; press: number };
}

const opened = (req: ApprovalRequest): BoxState => ({ req, list: {}, sel: 0, typing: false, ticks: NO_TICKS });

/**
 * The box for a question the model asks with ask_user: the question as its title, a numbered row for each option and
 * one for "Something else", which opens a text box. It is drawn where the approval box is, since a question rides
 * the approval route, and answers through the same callback: `{ pick: n }` for an option, `{ feedback: text }` for
 * the user's own words and 'no' for Esc, which skips the question (the model is told nobody picked and carries on).
 *
 * Where the question takes several options its rows are ticked and Enter sends them together, `{ picks }`. The words
 * typed for "Something else" are then one more tick, so Enter in the text box goes back to the list with them.
 *
 * It answers to none of an approval's own keys (y, n, e), and nothing but the user's choice may answer it: see
 * autoAnswersWaiting for shift+tab.
 */
export function Question({
  req,
  onAnswer,
  width,
  maxRows,
  rowsUnder = 1,
}: {
  req: ApprovalRequest;
  onAnswer: (a: ApprovalAnswer) => void;
  /** The columns the box has, its left bar and padding included. */
  width: number;
  /** The rows the box may take, so its last lines stay on a short screen (see questionLayout). */
  maxRows: number;
  /** The blank rows under it: none in a window too short for the prompt, where the status bar has its own. */
  rowsUnder?: number;
}) {
  // Held in a ref and read by the key handler, not from the last render: keys that arrive in one read (↓ ↓ enter)
  // are handled before the box is drawn again, and each must see where the one before it left the cursor. It is
  // kept with its request, so a question that takes another's place starts on its first row, with its own moment of
  // appearing (keys typed ahead of it must not answer it).
  const box = useRef<BoxState>(opened(req));
  if (box.current.req !== req) box.current = opened(req);
  const [, redraw] = useState(0);
  const show = (next: Partial<BoxState>) => {
    box.current = { ...box.current, ...next };
    redraw((n) => n + 1);
  };
  const { sel, typing, list, ticks } = box.current;
  const shownFor = useShownFor(list);
  useAnswerKeys(typing);
  const question = req.question;
  const fit = question && questionLayout(question, { sel, ticks, typing, width, maxRows });

  /** One key on the list. */
  const onListKey = (input: string, key: Key) => {
    const now = box.current;
    // The text box may have opened on a key from this same read; what follows it is not for the list.
    if (!question || !fit || now.typing) return;
    const action = questionAction(input, key, now.sel, question, now.ticks);
    if (!action) return;
    const isCut = (row: number) => isRowCut(question, row, fit, width, now.ticks);
    /** Moves to a row. One that was cut gets its moment to be read, as if the list had just appeared. */
    const select = (row: number) => show(isCut(row) ? { sel: row, list: {} } : { sel: row });
    if ('move' in action) return select(action.move);
    // A row that a key from this same read moved to isn't drawn yet, so nobody has read it.
    if (now.list !== list || !canAnswerApproval(key, shownFor())) return;
    // Unlike an answer, a tick shows and can be taken back, so a quick second press counts (pressesSoFar). Only the
    // repeats of a key held down must not: they would flip the row back, or open the text box of the row they unticked.
    const press = pressesSoFar();
    if (now.tickedBy?.input === input && now.tickedBy.press === press) return;
    // A number picks or ticks what has been read. An option that is cut shows whole once it is selected: then its
    // number, Enter or Space chooses it, as a new press after the usual moment to read it.
    const row = 'pick' in action ? action.pick - 1 : 'toggle' in action ? action.toggle : now.sel;
    if (row !== now.sel && isCut(row)) return select(row);
    if ('pick' in action) onAnswer({ pick: action.pick });
    else if ('toggle' in action) show({ ticks: toggled(now.ticks, action.toggle), tickedBy: { input, press } });
    else if ('other' in action) show({ sel: question.options.length, typing: true });
    else if ('skip' in action) onAnswer('no');
    else {
      const answer = ticksAnswer(question, now.ticks);
      if (answer) onAnswer(answer);
    }
  };

  useKeyInput(
    (input, key) => {
      if (!question) return;
      const keys = keysInRead(input, key, question);
      // Several keys in one read that start with the key heard last: it may still be held, since before the box could
      // be seen or since it ticked a row, or be pressed again. A tick that nobody meant could go out with the Enter
      // behind it, so such a read does nothing.
      if (keys.length > 1 && keys[0].input === keyHeardBefore()) return;
      for (const pressed of keys) onListKey(pressed.input, pressed.key);
    },
    { isActive: !!question && !typing },
  );

  // Esc in the text box goes back to the list, where Esc skips the question. Esc twice is how the prompt box is
  // cleared, so a double tap is in the fingers: the list counts as newly appeared, and the second Esc of a double
  // tap comes too soon to answer it.
  useKeyInput(
    (_input, key) => {
      if (key.escape) show({ typing: false, list: {} });
    },
    { isActive: typing },
  );

  /**
   * Sends the words typed in the text box or, where several options can be ticked, ticks their row. The list counts as
   * newly appeared then too: the Enter that kept the words, held or pressed twice, must not go on to send the answer.
   */
  const onWords = (words: string) => {
    if (!question?.multiple) return onAnswer({ feedback: words });
    // Two lines in one read: the text box had closed when the second was typed.
    if (box.current.typing) show({ typing: false, list: {}, ticks: withWords(box.current.ticks, question, words) });
  };

  if (!question || !fit) return null;
  return (
    <Box
      flexDirection="column"
      backgroundColor={theme.panel}
      paddingX={1}
      paddingY={fit.spaced ? 1 : 0}
      marginBottom={rowsUnder}
      borderStyle="bold"
      borderTop={false}
      borderRight={false}
      borderBottom={false}
      borderLeftColor={theme.accent}
    >
      <Text bold color={theme.accent}>
        {fit.title.join('\n')}
      </Text>
      {fit.rows.map((lines, k) =>
        lines.length ? (
          <Box key={k}>
            {/* The cursor, number and mark keep their width, so a long option wraps under its own first word. */}
            <Box flexShrink={0}>
              <Text color={k === sel ? theme.accent : theme.faint}>{k === sel ? '❯ ' : '  '}</Text>
              <Text color={k === sel && !typing ? theme.cream : theme.muted}>{k + 1}. </Text>
              {question.multiple ? (
                <Text color={ticks.rows.includes(k) ? theme.ok : theme.muted}>{tickMark(ticks, k)}</Text>
              ) : null}
            </Box>
            <Text color={k === sel && !typing ? theme.cream : theme.muted}>{lines.join('\n')}</Text>
          </Box>
        ) : null,
      )}
      {typing ? (
        <Box flexDirection="column">
          <Text color={theme.muted}>{typeHint(question)}</Text>
          {/* The text box sends nothing for an empty line, so an empty answer leaves it open. */}
          <TextInput
            active
            width={width - PANEL_EDGE}
            maxLines={fit.lines}
            onSubmit={(text) => onWords(text.trim())}
            initialValue={ticks.words}
            placeholder="your answer"
          />
        </Box>
      ) : fit.hint ? (
        <Text color={theme.faint}>{questionHint(question, ticks.rows.length > 0)}</Text>
      ) : null}
    </Box>
  );
}
