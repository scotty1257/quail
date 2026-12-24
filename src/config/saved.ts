import type { TomlScalar } from './edit';
import { type ConfigField, fieldValue, outOfUseNote, splitKey } from './fields';
import { type Config, readConfig } from './index';
import { keptOutOfUse } from './startcheck';

/**
 * How a settings list reads each setting's value. One that waits for a restart comes from the file at `path`: saveField
 * leaves it as it was in `running`, so the list would show the old value, and a press on a switch would save the same
 * one again. One that applies now comes from `running`, which /say may have changed for this session alone. While the
 * file can't be read the running values stand in for it. A save then changes nothing and names the line to correct
 * (whyUnreadable).
 */
export function savedValues(running: Config, path: string): (field: ConfigField) => TomlScalar {
  const saved = savedConfig(path) ?? running;
  return (field) => fieldValue(field.applies === 'restart' ? saved : running, field);
}

/**
 * What a choice setting's saved value puts out of use, in the words saveField returned when it was saved: a client that
 * lost that answer with its connection reads the settings again, and would only see that the value was saved.
 */
export function savedNotes(path: string): (field: ConfigField, value: TomlScalar) => string | undefined {
  const kept = keptOutOfUse(path);
  return (field, value) => {
    if (field.kind !== 'choice') return undefined;
    const { table, name } = splitKey(field.key);
    return outOfUseNote(kept(table, name, field.choices ?? []), value);
  };
}

function savedConfig(path: string): Config | undefined {
  try {
    return readConfig(path);
  } catch {
    return undefined;
  }
}
