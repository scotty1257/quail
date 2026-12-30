import { existsSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { writeFileAtomically } from '../schedule/files';
import { agentPlist } from '../schedule/plist';

/**
 * Quail.app opening by itself when the owner logs in, so the assistant works from then on (assistant.openAtLogin,
 * docs/superpowers/specs/2026-12-27-assistant/01-core.md, 16.7). It is a launch agent as schedules are, which launchd
 * reads at the next login: nothing is started now, so turning it on doesn't open a second Quail.
 */

/** The agent's name, and so its file's. */
export const OPEN_LABEL = 'fly.quail.open';

/** Where the file is, read when called so a test's home folder is the one used. */
export const openAgentPath = (): string => join(homedir(), 'Library', 'LaunchAgents', `${OPEN_LABEL}.plist`);

/**
 * The file's text: `open -g` starts the app in the background, so a login shows no window in front of what the owner
 * opens first. launchd passes on no environment, and the app reads its own.
 */
export function openAgentPlist(app: string): string {
  return agentPlist({
    label: OPEN_LABEL,
    program: ['/usr/bin/open', '-g', '-a', app],
    env: {},
    folder: homedir(),
    log: '/dev/null',
    intervals: [],
    atLogin: true,
  });
}

/**
 * Has the app open at login, or no longer. `app` is the path of the .app bundle; anything else is refused, since the
 * file would start whatever it names at every login. The file is written only when it says something else, and taken
 * away only when it is there: macOS tells the owner of each new login item.
 */
export function setOpenAtLogin(on: boolean, app: string): void {
  const path = openAgentPath();
  if (!on) {
    if (existsSync(path)) rmSync(path, { force: true });
    return;
  }
  if (!isAbsolute(app) || !app.endsWith('.app'))
    throw new Error(`Quail can't open ${JSON.stringify(app)} at login: it isn't the path of an app.`);
  const text = openAgentPlist(app);
  if (existsSync(path) && readFileSync(path, 'utf8') === text) return;
  writeFileAtomically(path, text);
}

/** The .app bundle an app's executable is in (`…/Quail.app/Contents/MacOS/Quail`), or undefined when it is in none. */
export function appBundleOf(executable: string): string | undefined {
  const macos = dirname(executable);
  const contents = dirname(macos);
  const bundle = dirname(contents);
  const isInBundle = basename(macos) === 'MacOS' && basename(contents) === 'Contents' && bundle.endsWith('.app');
  return isAbsolute(executable) && isInBundle ? bundle : undefined;
}
