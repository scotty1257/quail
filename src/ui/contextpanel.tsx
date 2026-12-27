import { Box, Text } from 'ink';
import { useRef } from 'react';
import type { ContextBreakdown } from '../interaction/contextview';
import { Panel } from './components';
import {
  type ContextLine,
  type ContextScreenOptions,
  contextKey,
  contextScreen,
  GRID_GAP,
  openContextState,
  type Span,
} from './contextscreen';
import { eachKey, useKeyInput, useKeyState, useKeysPaused } from './keyinput';
import { toPageKey } from './settings';
import { screenReader, theme } from './theme';

/** A span's colour, read from the theme when drawn: the theme changes after import (light palette, accent). */
export function contextColour(tone: Span['tone']): string {
  const colours: Record<Span['tone'], string> = {
    system: theme.accent,
    tools: theme.accent2,
    messages: theme.ok,
    added: theme.buffText,
    free: theme.faint,
    buffer: theme.muted,
    text: theme.text,
    muted: theme.muted,
  };
  return colours[tone];
}

/** Fewer rows than this and the panel's lines need the two that its padding takes. */
const PADDED_LEAST_ROWS = 14;

/**
 * The /context panel: draws what contextScreen says and hands it the keys. The breakdown is the one read as it opened,
 * so a turn running behind it is neither watched nor disturbed.
 */
export function ContextPanel({
  breakdown,
  width,
  rows,
  isWorking,
  onSummarize,
  onClose,
}: {
  breakdown: ContextBreakdown;
  /** Columns for the panel's text. */
  width: number;
  /** Rows the panel may take, its padding included. */
  rows: number;
  /** Whether quail is working now, not as of the last frame: `/compact` is refused then. */
  isWorking: () => boolean;
  /** Closes the panel, whose numbers a summary changes, and runs `/compact`. */
  onSummarize: () => void;
  onClose: () => void;
}) {
  const [state, stateNow, setState] = useKeyState(() => openContextState(breakdown));
  const isPadded = rows >= PADDED_LEAST_ROWS;
  const options = (): ContextScreenOptions => ({
    width,
    rows: isPadded ? rows - 2 : rows,
    grid: !screenReader(),
    working: isWorking(),
  });
  const keysPaused = useKeysPaused(true);
  // The panel has the keys until the next frame: a second `s` before then must not ask for a second summary.
  const isLeaving = useRef(false);
  useKeyInput(
    eachKey((input, key) => {
      const pressed = toPageKey(input, key);
      const letter = pressed.ctrl || pressed.meta || pressed.enter || pressed.escape ? '' : pressed.input;
      // The prompt takes keys until the panel is up, and an `s` of what was being typed there must not summarize.
      if (isLeaving.current || (letter && !keysPaused())) return;
      const next = contextKey(stateNow(), { ...pressed, summarize: letter === 's' }, options());
      if (typeof next !== 'string') return setState(next);
      isLeaving.current = true;
      if (next === 'close') return onClose();
      onSummarize();
    }),
  );
  const screen = contextScreen(state, options());
  const gap = screen.spaced ? 1 : 0;
  return (
    <Panel bar={theme.accent} paddingY={isPadded ? 1 : 0}>
      <Text bold color={theme.cream}>
        {screen.title}
      </Text>
      <Text color={theme.muted}>{screen.headline}</Text>
      <Box marginY={gap} flexDirection={screen.beside ? 'row' : 'column'}>
        {screen.grid.length ? (
          <Box
            flexDirection="column"
            flexShrink={0}
            marginRight={screen.beside ? GRID_GAP : 0}
            marginBottom={screen.beside ? 0 : 1}
          >
            {screen.grid.map((line, i) => (
              <Spans key={i} spans={line} />
            ))}
          </Box>
        ) : null}
        <Box flexDirection="column">
          {screen.lines.map((line, i) => (
            <Row key={i} line={line} />
          ))}
        </Box>
      </Box>
      {screen.notes.map((note) => (
        <Text key={note} color={theme.muted}>
          {note}
        </Text>
      ))}
      {screen.message ? <Text color={theme.err}>{screen.message}</Text> : null}
      {screen.footer ? <Text color={theme.faint}>{screen.footer}</Text> : null}
    </Panel>
  );
}

function Row({ line }: { line: ContextLine }) {
  return (
    <Text>
      {line.selected !== undefined ? (
        <Text color={line.selected ? theme.accent : theme.faint}>{line.selected ? '❯ ' : '  '}</Text>
      ) : null}
      <Spans spans={line.spans} bright={line.selected} />
    </Text>
  );
}

/** A line's runs of colour; an empty line still takes its row. `bright` is the cursor's row, whose name stands out. */
function Spans({ spans, bright }: { spans: Span[]; bright?: boolean }) {
  if (!spans.length) return <Text> </Text>;
  return (
    <Text>
      {spans.map((s, i) => (
        <Text key={i} color={bright && s.tone === 'text' ? theme.cream : contextColour(s.tone)}>
          {s.text}
        </Text>
      ))}
    </Text>
  );
}
