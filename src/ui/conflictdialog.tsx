import { Box, Text } from 'ink';
import { useRef, useState } from 'react';
import wrapAnsi from 'wrap-ansi';
import { type ConflictChoice, type ConflictPrompt, type ConflictState, conflictKey } from './conflict';
import { useKeyInput } from './keyinput';
import { detab } from './markdown';
import { theme } from './theme';

/**
 * Asks before /undo or /rewind overwrites changes made outside quail: the diff of what would be lost (red is on disk
 * now, green is what would be written), scrolled like the approval dialog's preview, and the choices, Cancel first.
 */
export function ConflictDialog({
  prompt,
  onChoose,
  width = 80,
  maxPreviewLines = 30,
}: {
  prompt: ConflictPrompt;
  /** Called once with the choice; the host closes the dialog, then runs `prompt.onChoose`. */
  onChoose: (c: ConflictChoice) => void;
  width?: number;
  /** Preview rows that fit on screen with the title and options; a longer preview scrolls (PgUp/PgDn). */
  maxPreviewLines?: number;
}) {
  const [state, setState] = useState<ConflictState>({ sel: 0, offset: 0 });
  // When this prompt appeared: keys typed ahead of it must not answer it.
  const shown = useRef({ prompt, at: Date.now() });
  if (shown.current.prompt !== prompt) shown.current = { prompt, at: Date.now() };
  const rows = wrapAnsi(detab(prompt.preview), Math.max(20, width - 6), { hard: true, trim: false }).split('\n');
  const fit = Math.max(4, maxPreviewLines);
  const scrolls = rows.length > fit;
  const shownRows = scrolls ? rows.slice(state.offset, state.offset + fit - 1) : rows;

  useKeyInput((input, key) => {
    const r = conflictKey(state, input, key, {
      options: prompt.options.length,
      rows: rows.length,
      fit,
      ms: Date.now() - shown.current.at,
    });
    if ('choose' in r) onChoose(prompt.options[r.choose].value);
    else setState(r.state);
  });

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
      borderLeftColor={theme.warn}
    >
      <Text bold color={theme.warn}>
        {prompt.title}
      </Text>
      <Text color={theme.muted}>
        Red lines are on disk now and would be lost; green lines are what would be written.
      </Text>
      <Box marginY={1} flexDirection="column" backgroundColor={theme.panel2} paddingX={1}>
        <Text>{shownRows.join('\n')}</Text>
        {scrolls ? (
          <Text color={theme.faint}>
            {`── lines ${state.offset + 1}–${Math.min(rows.length, state.offset + fit - 1)} of ${rows.length} · PgUp/PgDn to scroll ──`}
          </Text>
        ) : null}
      </Box>
      {prompt.options.map((o, k) => (
        <Text key={o.value}>
          <Text color={k === state.sel ? theme.accent : theme.faint}>{k === state.sel ? '❯ ' : '  '}</Text>
          <Text color={k === state.sel ? theme.cream : theme.muted}>
            {k + 1}. {o.label}
          </Text>
        </Text>
      ))}
      <Text color={theme.faint}>↑↓ select · enter confirm · esc cancel</Text>
    </Box>
  );
}
