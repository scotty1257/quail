import { spawnSync } from 'node:child_process';
import { canSandbox } from '../src/sandbox';

/**
 * Whether the tests themselves run in a sandbox, as those that a quail in auto mode starts do. macOS puts no sandbox in
 * another one there, starts no `ps` and gives no program a terminal. A test that needs one of these can only fail, so it
 * is skipped: one in which auto mode runs a command, a hook or a check needs the first.
 *
 * Nothing but macOS's own words for this count: where sandbox-exec fails for another reason the tests have to say so.
 * `npm test` has a sandbox around the run too, but lets sandbox-exec and `ps` out of it (scripts/run-tests.mjs).
 */
export const isRunInSandbox = canSandbox && isRefusedSandbox();

/** Whether a test can have quail put a program in a sandbox. */
export const canStartSandbox = canSandbox && !isRunInSandbox;

function isRefusedSandbox(): boolean {
  const args = ['-p', '(version 1)(allow default)', '/usr/bin/true'];
  const { stderr } = spawnSync('/usr/bin/sandbox-exec', args, { encoding: 'utf8' });
  return /sandbox_apply: Operation not permitted/.test(stderr);
}
