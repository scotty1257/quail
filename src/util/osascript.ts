import { notOwnersHome } from './ownhome';

/**
 * macOS's own osascript, by its full path: a folder on the PATH could have another, which would be given the owner's
 * notes and events and act in their name. None with another HOME (notOwnersHome). QUAIL_OSASCRIPT_BIN is for tests,
 * which must never reach the developer's apps or screen (test/setup.ts).
 */
export const osascriptBin = (): string | undefined =>
  process.env.QUAIL_OSASCRIPT_BIN || (notOwnersHome() ? undefined : '/usr/bin/osascript');
