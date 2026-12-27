import { Box, type Key, Text } from 'ink';
import type { Config } from '../config';
import type { TomlScalar } from '../config/edit';
import { CONFIG_FIELDS, type ConfigField, saveField } from '../config/fields';
import { savedValues } from '../config/saved';
import { tildify } from '../util/format';
import { Panel } from './components';
import { truncateEnd, truncateStart } from './graphemes';
import { eachKey, pastedLine, useHeldSinceBefore, useKeyInput, useKeyState } from './keyinput';
import { BOX } from './questionbox';
import {
  type PageKey,
  type PageRow,
  type PageState,
  pageKey,
  pageKeys,
  pageLayout,
  pageRows,
  pastedOnPage,
  savedMessage,
} from './settingspage';
import { theme } from './theme';

/** The widest label plus a gap, so every value starts in the same column. */
const LABEL_WIDTH = Math.max(...CONFIG_FIELDS.map((f) => f.label.length)) + 2;
/** The columns before a label: "❯ ". */
const CURSOR_WIDTH = 2;

/** The columns a value keeps in a narrow window. */
const VALUE_LEAST_WIDTH = 14;

/**
 * The /settings page: every setting in CONFIG_FIELDS, changed with the keys and saved to config.toml with its comments
 * kept. The key logic is in settingspage.ts; this draws it and does the save. It is `width` columns wide and at most
 * `maxRows` rows tall, less the blank row under it, and the list scrolls. `onApplied` runs after a save, so the App can
 * update the running session; what it returns is said after the save's own message.
 */
export function SettingsPanel({
  config,
  path,
  width,
  maxRows,
  onApplied,
  onClose,
}: {
  config: Config;
  path: string;
  width: number;
  maxRows: number;
  onApplied?: (field: ConfigField) => string | undefined;
  onClose: () => void;
}) {
  const [state, stateNow, setState] = useKeyState<PageState>({ cursor: 0 });
  // The values the page shows and cycles from, read as it opens and after each save.
  const [current, currentNow, setCurrent] = useKeyState(() => savedValues(config, path));

  // The Enter that opened the page, held, must not change the first setting on it.
  const heldSinceBefore = useHeldSinceBefore(path);

  useKeyInput(
    eachKey((input, key) => {
      if (heldSinceBefore()) return;
      const result = pageKey(stateNow(), toPageKey(input, key), CONFIG_FIELDS, currentNow());
      if (result.close) return onClose();
      let next = result.state;
      if (result.save) {
        const { field, value } = result.save;
        const message = saveSetting(path, config, field, value, onApplied);
        if (message?.tone === 'ok') setCurrent(savedValues(config, path));
        // A refused value stays in the editor, to be corrected there.
        next = message?.tone === 'ok' ? { ...next, message } : { ...stateNow(), message };
      }
      setState(next);
    }),
    { onPaste: (text) => setState(pastedOnPage(stateNow(), pastedLine(text))) },
  );

  const layout = pageLayout(CONFIG_FIELDS[state.cursor], state.message?.text, width, maxRows);
  const gap = layout.spaced ? 1 : 0;
  const { rows, cursor } = pageRows(CONFIG_FIELDS, state.cursor, layout.listRows);
  const editing = state.draft !== undefined;
  return (
    <Panel bar={theme.accent} paddingY={gap} marginBottom={1}>
      <Text wrap="truncate-end">
        <Text bold color={theme.cream}>
          Settings
        </Text>
        <Text color={theme.faint}>{`   ${tildify(path)}`}</Text>
      </Text>
      <Box flexDirection="column" marginTop={gap}>
        {rows.map((row, i) => (
          <SettingsRow
            key={i}
            row={row}
            selected={i === cursor}
            draft={i === cursor ? state.draft : undefined}
            current={current}
            width={width - BOX.edgeColumns}
          />
        ))}
      </Box>
      <Box flexDirection="column" marginTop={gap}>
        {layout.help.map((line, i) => (
          <Text key={line} color={i < layout.help.length - 1 ? theme.muted : theme.faint}>
            {line}
          </Text>
        ))}
        {layout.message.map((line) => (
          <Text key={line} color={state.message?.tone === 'ok' ? theme.ok : theme.err}>
            {line}
          </Text>
        ))}
        <Text color={theme.faint}>{pageKeys(editing)}</Text>
      </Box>
    </Panel>
  );
}

/**
 * Write one setting and say what happened. A failed save leaves the file and the config as they were. Exported for the
 * test that compares this with the hub's config.set.
 */
export function saveSetting(
  path: string,
  config: Config,
  field: ConfigField,
  value: TomlScalar,
  onApplied: ((field: ConfigField) => string | undefined) | undefined,
): PageState['message'] {
  let changes: string | undefined;
  try {
    changes = saveField(path, config, field, value);
  } catch (e) {
    return { text: (e as Error).message, tone: 'error' };
  }
  const note = [changes, onApplied?.(field)].filter(Boolean).join(' ');
  return { text: savedMessage(field, value, note), tone: 'ok' };
}

/**
 * Ink's key flags in the shape pageKey reads, and the /tune panel's tuneKey. A chord with Cmd or Hyper, which a terminal
 * with the kitty protocol tells of, is a key that does nothing: Cmd+M must not act as an `m`, nor Cmd+Enter as Enter.
 */
export function toPageKey(input: string, key: Key): PageKey {
  if (key.super || key.hyper) return { input: '', meta: true };
  return {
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
}

function SettingsRow({
  row,
  selected,
  draft,
  current,
  width,
}: {
  row: PageRow;
  selected: boolean;
  /** The text being typed, when this row's field is being edited. */
  draft?: string;
  current: (f: ConfigField) => TomlScalar;
  /** Columns for the row: a longer one is cut, so the list is as tall as it was measured. */
  width: number;
}) {
  if ('heading' in row) {
    return (
      <Text bold color={theme.accent} wrap="truncate-end">
        {row.heading}
      </Text>
    );
  }
  const { field } = row;
  // The row takes one line, whatever it holds. A narrow window cuts the label before the value, and of a long draft the
  // end shows, where the typing goes on.
  const label = Math.min(LABEL_WIDTH, Math.max(1, width - CURSOR_WIDTH - VALUE_LEAST_WIDTH));
  return (
    <Text wrap="truncate-end">
      <Text color={selected ? theme.accent : theme.faint}>{selected ? '❯ ' : '  '}</Text>
      <Text color={selected ? theme.cream : theme.text}>{truncateEnd(field.label, label - 1).padEnd(label)}</Text>
      <FieldValue
        field={field}
        value={current(field)}
        draft={draft === undefined ? undefined : truncateStart(draft, width - CURSOR_WIDTH - label - 1)}
      />
    </Text>
  );
}

/** A setting's value as the row shows it: a switch, a choice, or the text or number, with the draft and its cursor. */
function FieldValue({ field, value, draft }: { field: ConfigField; value: TomlScalar; draft?: string }) {
  if (draft !== undefined) {
    return (
      <Text>
        <Text color={theme.cream}>{draft}</Text>
        <Text color={theme.accent}>█</Text>
      </Text>
    );
  }
  if (field.kind === 'bool') {
    return value ? <Text color={theme.ok}>● on</Text> : <Text color={theme.faint}>○ off</Text>;
  }
  if (field.kind === 'choice') return <Text color={theme.cream}>{`‹ ${value} ›`}</Text>;
  if (value === '') return <Text color={theme.faint}>(empty)</Text>;
  return <Text color={theme.cream}>{String(value)}</Text>;
}
