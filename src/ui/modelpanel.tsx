import { Text } from 'ink';
import { useEffect, useSyncExternalStore } from 'react';
import { Panel } from './components';
import { eachKey, pastedLine, useAnswerKeys, useHeldSinceBefore, useKeyInput, useShownFor } from './keyinput';
import type { ModelBrowser } from './modelbrowser';
import { choosesIn, fitPicker, type Line, type PickerKey, top } from './modelpicker';
import { theme } from './theme';
import { canAnswerApproval } from './typeahead';

/** A line's colour, read from the theme when drawn: the theme changes after import (light palette, accent). */
function colour(tone: Line['tone'] = 'text'): string {
  if (tone === 'error') return theme.err;
  return theme[tone];
}

/**
 * The /model picker: draws what pickerScreen says for the browser's state and hands it the keys. Everything else is
 * in modelpicker.ts (state and screens) and modelbrowser.ts (the work). Unmounting (esc, ctrl+c, a choice) disposes the
 * browser, which stops a search or download in flight.
 */
export function ModelPanel({
  browser,
  width,
  visible,
  rows,
}: {
  browser: ModelBrowser;
  /** Columns for a list row, the cursor gutter excluded. */
  width: number;
  /** List rows shown at once, from the terminal's height. */
  visible: number;
  /** Rows the panel's text may take, its padding excluded. */
  rows: number;
}) {
  const state = useSyncExternalStore(browser.subscribe, browser.getState);
  useEffect(() => () => browser.dispose(), [browser]);
  // An Enter that is held picks once: not from the list it opened, nor from the next one.
  const heldSinceBefore = useHeldSinceBefore(top(state).name);
  // By name: a view is a new object after every key, and one that comes up by itself (a failed load) counts anew.
  const shownFor = useShownFor(top(state).name);
  useAnswerKeys(true);
  useKeyInput(
    eachKey((input, key) => {
      if ((key.return || key.escape) && heldSinceBefore()) return;
      const pressed: PickerKey = {
        input,
        up: key.upArrow,
        down: key.downArrow,
        left: key.leftArrow,
        right: key.rightArrow,
        enter: key.return,
        escape: key.escape,
        backspace: key.backspace || key.delete,
        ctrl: key.ctrl,
        meta: key.meta,
        tab: key.tab,
      };
      if (choosesIn(browser.getState(), pressed) && !canAnswerApproval(key, shownFor())) return;
      browser.key(pressed);
    }),
    { onPaste: (text) => browser.paste(pastedLine(text)) },
  );
  const screen = fitPicker(state, { width, visible, rows });
  return (
    <Panel bar={theme.accent} paddingY={1}>
      <Text bold color={theme.cream}>
        {screen.title}
      </Text>
      {screen.lines.map((line, i) => (
        <Text key={i} color={colour(line.tone)}>
          {line.selected !== undefined ? (
            <Text color={line.selected ? theme.accent : theme.faint}>{line.selected ? '❯ ' : '  '}</Text>
          ) : null}
          <Text color={line.selected ? theme.cream : undefined}>{line.text || ' '}</Text>
          {line.hint ? <Text color={theme.faint}> {line.hint}</Text> : null}
        </Text>
      ))}
      <Text color={theme.faint}>{screen.footer}</Text>
    </Panel>
  );
}
