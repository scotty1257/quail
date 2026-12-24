import { inDesktopApp } from './inapp';

/** Where what this process says is read: the terminal it runs in, the desktop app, or a browser on `quail web`. */
export type Surface = 'terminal' | 'app' | 'web';

let toBrowsers = false;

/** `quail web` says this before it opens a conversation; from then on a browser reads what this process says. */
export function servesBrowsers(): void {
  toBrowsers = true;
}

/**
 * This process's surface. It never changes while conversations run. For wording, and for what only the user's own
 * machine can tell: a server's address says nothing about where the user is (currentPlace).
 */
export function surface(): Surface {
  if (inDesktopApp()) return 'app';
  return toBrowsers ? 'web' : 'terminal';
}
