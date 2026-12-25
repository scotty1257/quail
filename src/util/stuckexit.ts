import { spawn } from 'node:child_process';

/** How long a process that is exiting has for it, in seconds. */
const EXIT_SEC = 1;

/** Prints the shell's parent as it is now ($PPID stays what it was at the start). The container's image has no `ps`. */
const PRINT_PARENT =
  process.platform === 'linux' ? `sed -n 's/^PPid:[^0-9]*//p' "/proc/$$/status"` : 'ps -o ppid= -p $$';

/**
 * Kills process $1 if it is still there: only then is it this shell's parent. Once it has gone, the shell has another
 * parent, and the number may belong to another process. No answer means no kill.
 */
const KILL_PARENT = [
  `sleep ${EXIT_SEC}`,
  `parent=$(${PRINT_PARENT}) || exit`,
  // Without quotes, since ps puts spaces before the number.
  '[ $parent = "$1" ] && kill -KILL "$1"',
].join('\n');

/**
 * Ends this process when it can't exit by itself: Node waits for every file read that is under way, and one on a
 * network drive that is gone may never end. Nothing here can run any more by then, so a shell that outlives the
 * process kills it, soon after its own exit handlers are done. For an `exit` handler; what saves or cleans up has to
 * run before it. `pid` is another process only in the test that it is left alone.
 */
export function endIfStuck(pid = process.pid): void {
  try {
    const killer = spawn('/bin/sh', ['-c', KILL_PARENT, 'sh', String(pid)], {
      detached: true,
      stdio: 'ignore',
      // The current folder, and those in PATH and PWD, may be on the drive that is gone: the shell would wait for it too.
      cwd: '/',
      env: { PATH: '/usr/bin:/bin' },
    });
    killer.on('error', () => {});
    killer.unref();
  } catch {}
}
