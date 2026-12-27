import { realpathSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';

/** The folder itself, however its path is spelled: a link to it, or with a slash at the end. */
function realPath(folder: string): string {
  try {
    return realpathSync(folder);
  } catch {
    return folder;
  }
}

/**
 * Why this process leaves the Mac's launchd, apps and screen alone, or undefined. They belong to whoever is logged in,
 * wherever HOME points, and a quail with another HOME is a trial run in a folder of its own, or a test.
 */
export const notOwnersHome = (): string | undefined =>
  realPath(homedir()) === realPath(userInfo().homedir)
    ? undefined
    : `HOME is ${homedir()}, which is not your home folder`;
