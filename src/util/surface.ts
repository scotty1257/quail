import { inDesktopApp } from './inapp';

/** Where what this process says is read: the terminal it runs in, the desktop app, or a browser on `quail web`. */
export type Surface = 'terminal' | 'app' | 'web';

let toBrowsers = false;

/** `quail web` says this before it opens a conversation; from then on a browser reads what this process says. */
export function servesBrowsers(): void {
  toBrowsers = true;
}

/** This process's surface. It never changes while conversations run. Only for wording. */
export function surface(): Surface {
  if (inDesktopApp()) return 'app';
  return toBrowsers ? 'web' : 'terminal';
}
