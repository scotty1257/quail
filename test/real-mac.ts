import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * No test changes the developer's launchd, posts a notification or opens a browser on their screen. Each program is
 * named by an environment variable, which test/setup.ts points at a script that only writes down that it was run. A
 * test of a schedule hands in its own (`Launchd`, `ScheduleParts`) and one of the browser a stand-in (fakeChrome), so
 * whatever reaches the script came from one that forgot.
 */

let calls = '';

/** Points quail at the scripts, which are kept in `folder`. */
export function refuseRealMac(folder: string): void {
  calls = join(folder, 'mac-calls');
  for (const [variable, name] of [
    ['QUAIL_LAUNCHCTL_BIN', 'launchctl'],
    ['QUAIL_OSASCRIPT_BIN', 'osascript'],
    ['QUAIL_CHROME_BIN', 'chrome'],
  ]) {
    const script = join(folder, `refused-${name}`);
    writeFileSync(script, `#!/bin/sh\necho "${name} $*" >> '${calls}'\necho 'refused: this is a test' >&2\nexit 1\n`);
    chmodSync(script, 0o755);
    process.env[variable] = script;
  }
}

/** What a test asked of the real programs since the last call, as sentences to fail it with. */
export function takeMacCalls(): string[] {
  if (!existsSync(calls)) return [];
  const lines = readFileSync(calls, 'utf8').trim().split('\n');
  rmSync(calls, { force: true });
  return lines.map(
    (line) => `A test ran the real \`${line}\`. Hand in a fake one (test/fake-launchd.ts, test/fake-chrome.ts).`,
  );
}
