import { spawnSync } from 'node:child_process';
import { osascriptBin } from '../util/osascript';

/** Shows a notification. Returns whether macOS took it. */
export type Notify = (title: string, text: string) => boolean;

/** Reads both texts as arguments. Written into the script they would be part of it, and one of them quotes a server. */
const SCRIPT = ['on run argv', '  display notification (item 2 of argv) with title (item 1 of argv)', 'end run'];

/**
 * A notification on this Mac's screen, waited for: a run ends right after it. One that can't be shown is no failure
 * of the run, whose conversation is saved, and `quail schedule` says how it went.
 */
export const showNotification: Notify = (title, text) => {
  const bin = osascriptBin();
  if (!bin) return false;
  // `--`, since a text that starts with a dash would be read as an option.
  const script = SCRIPT.flatMap((line) => ['-e', line]);
  return spawnSync(bin, [...script, '--', title, text], { stdio: 'ignore', timeout: 10_000 }).status === 0;
};
