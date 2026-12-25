import { spawn } from 'node:child_process';

/** How long a process that is exiting has for it, in seconds. */
const EXIT_SEC = 1;

/**
 * Ends this process when it can't exit by itself: Node waits for every file read that is under way, and one on a
 * network drive that is gone may never end. Nothing here can run any more by then, so a shell that outlives the
 * process kills it, soon after its own exit handlers are done. For an `exit` handler.
 */
export function endIfStuck(): void {
  try {
    const killer = spawn('/bin/sh', ['-c', `sleep ${EXIT_SEC}; kill -KILL "$1"`, 'sh', String(process.pid)], {
      detached: true,
      stdio: 'ignore',
    });
    killer.on('error', () => {});
    killer.unref();
  } catch {}
}
