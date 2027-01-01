import { Box, Text } from 'ink';
import { useMemo } from 'react';
import wrapAnsi from 'wrap-ansi';
import { wrapped } from '../interaction/assistantcard';
import { nameInOneLine, writtenOut } from '../util/text';
import { PREVIEW_LEAST, PREVIEW_PADDING, scrollLine } from './approvalbox';
import { type ConflictChoice, type ConflictPrompt, type ConflictState, conflictKey } from './conflict';
import { useAnswerKeys, useKeyInput, useKeyState, useShownFor } from './keyinput';
import { detab } from './markdown';
import { theme } from './theme';
import { listFit, PANEL_EDGE, textRows } from './viewport';

const LEGEND = 'Red lines are on disk now and would be lost; green lines are what would be written.';
const START: ConflictState = { sel: 0, offset: 0 };
const KEYS = '↑↓ select · enter confirm · esc cancel';

/**
 * Asks before /undo or /rewind overwrites changes made outside quail: the diff of what would be lost (red is on disk
 * now, green is what would be written), scrolled like the approval dialog's preview, and the choices, Cancel first.
 * /assistant asks in it too, with the whole text of a card in place of the diff.
 */
export function ConflictDialog({
  prompt,
  onChoose,
  width = 80,
  maxRows = Number.POSITIVE_INFINITY,
}: {
  prompt: ConflictPrompt;
  /** Called once with the choice; the host closes the dialog, then runs `prompt.onChoose`. */
  onChoose: (c: ConflictChoice) => void;
  /** The columns the box has, its bar and padding included. */
  width?: number;
  /** The rows it may take: the preview scrolls in what the title, the options and the keys leave. */
  maxRows?: number;
}) {
  const [kept, keptNow, setKept] = useKeyState({ prompt, state: START });
  // Another prompt in its place starts anew: what was chosen for the one before would be a yes nobody gave.
  const stateOf = (k: typeof kept): ConflictState => (k.prompt === prompt ? k.state : START);
  const state = stateOf(kept);
  // Keys typed ahead of this prompt must not answer it.
  const shownFor = useShownFor(prompt);
  useAnswerKeys();
  const inner = Math.max(1, width - PANEL_EDGE - PREVIEW_PADDING);
  const rows = useMemo(() => {
    const preview = detab(prompt.preview);
    const drawn = prompt.isDiff ? wrapAnsi(preview, inner, { hard: true, trim: false }) : wrapped(preview, inner);
    return drawn.split('\n');
  }, [prompt, inner]);
  const title = wrapped(nameInOneLine(prompt.title), width - PANEL_EDGE);
  const legend = prompt.isDiff ? [LEGEND] : [];
  const labels = prompt.options.map((o, k) => `${k + 1}. ${writtenOut(o.label)}`);
  const { rows: room, spaced } = listFit({
    rows: maxRows,
    around: textRows([title, ...legend, ...labels.map((label) => `❯ ${label}`), KEYS], width - PANEL_EDGE),
    blanks: 4,
    want: rows.length,
    least: PREVIEW_LEAST,
  });
  // One row of the preview and the line that says there is more, however short the screen.
  const fit = Math.max(2, room);
  const gap = spaced ? 1 : 0;
  const scrolls = rows.length > fit;
  // Held to the diff's end here too: a resize can make room for more of it.
  const first = scrolls ? Math.min(state.offset, rows.length - (fit - 1)) : 0;
  const shownRows = scrolls ? rows.slice(first, first + fit - 1) : rows;

  useKeyInput((input, key) => {
    const r = conflictKey(stateOf(keptNow()), input, key, {
      options: prompt.options.length,
      rows: rows.length,
      fit,
      ms: shownFor(),
    });
    if ('choose' in r) onChoose(prompt.options[r.choose].value);
    else setKept({ prompt, state: r.state });
  });

  return (
    <Box
      flexDirection="column"
      backgroundColor={theme.panel}
      paddingX={1}
      paddingY={gap}
      marginBottom={1}
      borderStyle="bold"
      borderTop={false}
      borderRight={false}
      borderBottom={false}
      borderLeftColor={theme.warn}
    >
      <Text bold color={theme.warn}>
        {title}
      </Text>
      {legend.map((line) => (
        <Text key={line} color={theme.muted}>
          {line}
        </Text>
      ))}
      <Box marginY={gap} flexDirection="column" backgroundColor={theme.panel2} paddingX={1}>
        <Text>{shownRows.join('\n')}</Text>
        {scrolls ? (
          <Text color={theme.faint}>
            {scrollLine({ first, shown: shownRows.length, total: rows.length, width: inner })}
          </Text>
        ) : null}
      </Box>
      {prompt.options.map((o, k) => (
        <Text key={o.value}>
          <Text color={k === state.sel ? theme.accent : theme.faint}>{k === state.sel ? '❯ ' : '  '}</Text>
          <Text color={k === state.sel ? theme.cream : theme.muted}>{labels[k]}</Text>
        </Text>
      ))}
      <Text color={theme.faint}>{KEYS}</Text>
    </Box>
  );
}
