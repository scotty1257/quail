import type { TomlScalar } from './edit';
import { type ConfigField, fieldValue } from './fields';
import { type Config, readConfig } from './index';

/**
 * How a settings list reads each setting's value. One that waits for a restart comes from the file at `path`: saveField
 * leaves it as it was in `running`, so the list would show the old value, and a press on a switch would save the same
 * one again. One that applies now comes from `running`, which /say may have changed for this session alone. While the
 * file can't be read the running values stand in for it. A save then changes nothing and says to set the key by hand,
 * not what is wrong with the file: `quail doctor` and the next start say that.
 */
export function savedValues(running: Config, path: string): (field: ConfigField) => TomlScalar {
  const saved = savedConfig(path) ?? running;
  return (field) => fieldValue(field.applies === 'restart' ? saved : running, field);
}

function savedConfig(path: string): Config | undefined {
  try {
    return readConfig(path);
  } catch {
    return undefined;
  }
}
