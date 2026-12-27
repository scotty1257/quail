import { Box, Text } from 'ink';
import { useEffect, useRef, useState } from 'react';
import type { Config, Mode } from '../config';
import { reloadTuned, saveTune, type TuneView, tuneView } from '../models/tune';
import { Panel } from './components';
import { eachKey, pastedLine, useHeldSinceBefore, useKeyInput, useKeyState, useKeysPaused } from './keyinput';
import { toPageKey } from './settings';
import { theme } from './theme';
import {
  actsAtOnce,
  appliedMessage,
  openTune,
  pastedOnTune,
  SET_MARK,
  type TuneChange,
  type TuneLine,
  type TuneMessage,
  type TuneState,
  tuneKey,
  tuneScreen,
} from './tunescreen';

/** A message's colour, read from the theme when drawn: the theme changes after import (light palette, accent). */
function messageColour(tone: TuneMessage['tone'] = 'info'): string {
  return { ok: theme.ok, error: theme.err, info: theme.muted }[tone];
}

/**
 * The /tune panel: the values of the model in `view`, which it keeps to whatever the conversation goes on with. The
 * keys and the lines are in tunescreen.ts; this draws them, saves to the config.toml at `path`, has the model loaded
 * again, and reads the values after each. It is `width` columns wide and at most `maxRows` rows tall, less the blank
 * row under it.
 */
export function TunePanel({
  config,
  path,
  mode,
  view,
  width,
  maxRows,
  aside = false,
  isWorking,
  say,
  onClose,
}: {
  config: Config;
  path: string;
  mode: Mode;
  /** The values as they were read before the panel opened. */
  view: TuneView;
  width: number;
  maxRows: number;
  /** Another box has the screen and the keys. The panel comes back as it was, with what was being typed. */
  aside?: boolean;
  /** Whether quail is working now, not as of the last frame: a reload would cut its reply off. */
  isWorking: () => boolean;
  /** Says what came of a reload that the panel was closed over. */
  say: (text: string, tone: 'ok' | 'error') => void;
  onClose: () => void;
}) {
  const [state, stateNow, setState] = useKeyState<TuneState>(() => openTune(view));
  const { model } = view;
  const [closed] = useState(() => new AbortController());
  useEffect(() => () => closed.abort(), [closed]);
  // Counts the readings of the values: one that ends after a later one has begun says nothing any more.
  const readings = useRef(0);

  /**
   * Reads the values as they are after a change or a reload, and says `message` with them, unless the panel has said
   * something else meanwhile: an error is newer than the save before it.
   */
  const readAgain = async (message: (view: TuneView) => TuneMessage) => {
    const reading = ++readings.current;
    const before = stateNow().message;
    const next = await tuneView(config, model, mode);
    if (reading !== readings.current) return;
    const now = stateNow();
    const isNewer = now.message !== undefined && now.message !== before;
    setState({ ...now, view: next, reloading: false, message: isNewer ? now.message : message(next) });
  };

  /** Saves a change; `after` is the state with it. A save that fails leaves the draft open, to be corrected there. */
  const save = (change: TuneChange, after: TuneState) => {
    try {
      saveTune(path, config, model, change.key, change.kind === 'set' ? change.value : undefined);
    } catch (e) {
      return setState({ ...stateNow(), message: { text: (e as Error).message, tone: 'error' } });
    }
    setState(after);
    void readAgain((next) => ({ text: appliedMessage(change, next), tone: 'ok' }));
  };

  const reload = async () => {
    if (isWorking()) {
      const message: TuneMessage = { text: "quail is working. Reload when it's done.", tone: 'error' };
      return setState({ ...stateNow(), message });
    }
    readings.current++;
    setState({ ...stateNow(), reloading: true, message: { text: `Reloading ${view.name}…`, tone: 'info' } });
    const [text, tone] = await reloadTuned(config, model).then(
      (done) => [done, 'ok'] as const,
      (e: Error) => [e.message, 'error'] as const,
    );
    if (!closed.signal.aborted) await readAgain(() => ({ text, tone }));
    if (closed.signal.aborted) say(text, tone);
  };

  // The key that opened the panel or closed the box over it, held, is not for the panel.
  const heldSinceBefore = useHeldSinceBefore(!aside && model);
  const keysPaused = useKeysPaused(aside);
  useKeyInput(
    eachKey((input, key) => {
      const pressed = toPageKey(input, key);
      // The values are read before the panel opens, which can take a second, and the prompt takes keys until then.
      const isTypedOn = !actsAtOnce(stateNow(), pressed) && !keysPaused();
      if (isTypedOn || heldSinceBefore()) return;
      const { state: next, effect } = tuneKey(stateNow(), pressed);
      if (!effect) return setState(next);
      if (effect.kind === 'close') return onClose();
      if (effect.kind === 'reload') return void reload();
      save(effect, next);
    }),
    { isActive: !aside, onPaste: (text) => setState(pastedOnTune(stateNow(), pastedLine(text))) },
  );

  if (aside) return null;
  const screen = tuneScreen(state, { width, maxRows });
  const gap = screen.spaced ? 1 : 0;
  return (
    <Panel bar={theme.accent} paddingY={gap} marginBottom={1}>
      {screen.title === undefined ? null : (
        <Text wrap="truncate-end">
          <Text bold color={theme.cream}>
            Tune
          </Text>
          <Text color={theme.muted}>{`  ${screen.title}`}</Text>
        </Text>
      )}
      <Box flexDirection="column" marginY={gap}>
        {screen.columns ? (
          <Text color={theme.faint} wrap="truncate-end">
            {`  ${screen.columns.label}${screen.columns.now}${screen.columns.maker}`}
          </Text>
        ) : null}
        {screen.lines.map((line, i) => (
          <Line key={i} line={line} />
        ))}
      </Box>
      <Words lines={screen.help} colour={theme.muted} />
      <Words lines={screen.message} colour={messageColour(state.message?.tone)} />
      <Words lines={screen.keys} colour={theme.faint} />
    </Panel>
  );
}

function Words({ lines, colour }: { lines: string[]; colour: string }) {
  return lines.map((line, i) => (
    <Text key={i} color={colour} wrap="truncate-end">
      {line}
    </Text>
  ));
}

function Line({ line }: { line: TuneLine }) {
  if ('heading' in line) {
    return (
      <Text bold color={theme.accent} wrap="truncate-end">
        {`  ${line.heading}`}
      </Text>
    );
  }
  const { selected, draft, isSet, isLocked } = line;
  return (
    <Text wrap="truncate-end">
      <Text color={selected ? theme.accent : theme.faint}>{selected ? '❯ ' : '  '}</Text>
      <Text color={selected ? theme.cream : theme.text}>{line.label}</Text>
      {draft === undefined ? (
        <Text color={isSet ? theme.cream : isLocked ? theme.faint : theme.muted}>{line.now}</Text>
      ) : (
        <>
          <Text color={theme.cream}>{draft}</Text>
          <Text color={theme.accent}>█</Text>
        </>
      )}
      {isSet ? <Text color={theme.accent}>{SET_MARK}</Text> : null}
      <Text color={theme.muted}>{line.gap + line.maker}</Text>
    </Text>
  );
}
