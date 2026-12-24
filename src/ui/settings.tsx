import { Box, type Key, Text } from 'ink';
import { useState } from 'react';
import type { Config } from '../config';
import type { TomlScalar } from '../config/edit';
import { CONFIG_FIELDS, type ConfigField, fieldValue, saveField } from '../config/fields';
import { tildify } from '../util/format';
import { Panel } from './components';
import { useKeyInput } from './keyinput';
import { type PageKey, type PageRow, type PageState, pageKey, pageRows, savedMessage } from './settingspage';
import { theme } from './theme';

/** The widest label plus a gap, so every value starts in the same column. */
const LABEL_WIDTH = Math.max(...CONFIG_FIELDS.map((f) => f.label.length)) + 2;

/**
 * The /settings page: every setting in CONFIG_FIELDS, changed with the keys and saved to config.toml with its comments
 * kept. The key logic is in settingspage.ts; this draws it and does the save. `height` is the number of list rows
 * shown, the rest scrolls. `onApplied` runs after a save, so the App can update the running session.
 */
export function SettingsPanel({
  config,
  path,
  height,
  onApplied,
  onClose,
}: {
  config: Config;
  path: string;
  height: number;
  onApplied?: (field: ConfigField, value: TomlScalar) => void;
  onClose: () => void;
}) {
  const [state, setState] = useState<PageState>({ cursor: 0 });
  // What this page saved, by key. A setting that takes effect at the next start stays as it was in the running config,
  // so the page shows (and cycles from) the value it wrote, not the one the session still runs with.
  const [saved, setSaved] = useState<ReadonlyMap<string, TomlScalar>>(new Map());
  const current = (f: ConfigField) => (saved.has(f.key) ? (saved.get(f.key) as TomlScalar) : fieldValue(config, f));

  useKeyInput((input, key) => {
    const result = pageKey(state, toPageKey(input, key), CONFIG_FIELDS, current);
    if (result.close) return onClose();
    let next = result.state;
    if (result.save) {
      const { field, value } = result.save;
      const message = saveSetting(path, config, field, value, onApplied);
      if (message?.tone === 'ok') setSaved((m) => new Map(m).set(field.key, value));
      next = { ...next, message };
    }
    setState(next);
  });

  const { rows, cursor } = pageRows(CONFIG_FIELDS, state.cursor, height);
  const field = CONFIG_FIELDS[state.cursor];
  const editing = state.draft !== undefined;
  return (
    <Panel bar={theme.accent} paddingY={1} marginBottom={1}>
      <Text>
        <Text bold color={theme.cream}>
          Settings
        </Text>
        <Text color={theme.faint}>{`   ${tildify(path)}`}</Text>
      </Text>
      <Box flexDirection="column" marginTop={1}>
        {rows.map((row, i) => (
          <SettingsRow
            key={i}
            row={row}
            selected={i === cursor}
            draft={i === cursor ? state.draft : undefined}
            current={current}
          />
        ))}
      </Box>
      {field ? (
        <Box flexDirection="column" marginTop={1}>
          <Text color={theme.muted}>{field.help}</Text>
          <Text color={theme.faint}>{field.applies === 'now' ? 'applies now' : 'takes effect next start'}</Text>
        </Box>
      ) : null}
      {state.message ? (
        <Text color={state.message.tone === 'ok' ? theme.ok : theme.err}>{state.message.text}</Text>
      ) : null}
      <Text color={theme.faint}>
        {editing ? 'enter save · ctrl+u clear · esc cancel' : '↑↓ move · enter/space change · ←→ cycle · esc close'}
      </Text>
    </Panel>
  );
}

/** Write one setting and say what happened. A failed save leaves the file and the config as they were. */
function saveSetting(
  path: string,
  config: Config,
  field: ConfigField,
  value: TomlScalar,
  onApplied: ((field: ConfigField, value: TomlScalar) => void) | undefined,
): PageState['message'] {
  try {
    saveField(path, config, field, value);
  } catch (e) {
    return { text: (e as Error).message, tone: 'error' };
  }
  onApplied?.(field, value);
  return { text: savedMessage(field, value), tone: 'ok' };
}

/** Ink's key flags in the shape pageKey reads. */
function toPageKey(input: string, key: Key): PageKey {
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
}: {
  row: PageRow;
  selected: boolean;
  /** The text being typed, when this row's field is being edited. */
  draft?: string;
  current: (f: ConfigField) => TomlScalar;
}) {
  if ('heading' in row) {
    return (
      <Text bold color={theme.accent}>
        {row.heading}
      </Text>
    );
  }
  const { field } = row;
  return (
    <Text>
      <Text color={selected ? theme.accent : theme.faint}>{selected ? '❯ ' : '  '}</Text>
      <Text color={selected ? theme.cream : theme.text}>{field.label.padEnd(LABEL_WIDTH)}</Text>
      <FieldValue field={field} value={current(field)} draft={draft} />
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
