import { Box, Text } from 'ink';
import { useRef, useState } from 'react';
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
import { useKeyInput } from './keyinput';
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
  onClose,
}: {
  breakdown: ContextBreakdown;
  /** Columns for the panel's text. */
  width: number;
  /** Rows the panel may take, its padding included. */
  rows: number;
  onClose: () => void;
}) {
  const [state, setState] = useState(() => openContextState(breakdown));
  // Two keys can arrive before the next render; the second acts on what the first left.
  const latest = useRef(state);
  const isPadded = rows >= PADDED_LEAST_ROWS;
  const o: ContextScreenOptions = { width, rows: isPadded ? rows - 2 : rows, grid: !screenReader() };
  useKeyInput((_input, key) => {
    const next = contextKey(
      latest.current,
      {
        up: key.upArrow,
        down: key.downArrow,
        left: key.leftArrow,
        right: key.rightArrow,
        enter: key.return,
        escape: key.escape,
      },
      o,
    );
    if (next === 'close') return onClose();
    latest.current = next;
    setState(next);
  });
  const screen = contextScreen(state, o);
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
      <Text color={theme.faint}>{screen.footer}</Text>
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
