import { render } from 'ink';
import { type Config, ensureConfigFile } from '../config';
import { configPath } from '../paths';
import { SettingsPanel } from '../ui/settings';

/**
 * `quail settings`: the /settings page on its own, from the shell. It needs a terminal to read keys from; without one
 * it points to `quail config`, which does the same from a script.
 */
export async function settingsCommand(config: Config) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    console.error('quail settings needs a terminal. From a script, use quail config list, get or set.');
    process.exitCode = 1;
    return;
  }
  ensureConfigFile();
  const ink = render(
    <SettingsPanel
      config={config}
      path={configPath()}
      width={process.stdout.columns || 80}
      // Less the blank row under it and the one the terminal's cursor is left on.
      maxRows={(process.stdout.rows || 24) - 2}
      onClose={() => ink.unmount()}
    />,
  );
  await ink.waitUntilExit();
}
