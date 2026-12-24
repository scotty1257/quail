import type { Route } from './router';

/** What the page does when a command asks it to open something (a client.effect `open`). */
export type SurfaceAction = { go: Route } | { show: 'output' | 'context' | 'changes' } | { error: string };

/**
 * The page's answer to a command's `open`: /settings goes to the Settings page, /exit (`home`) leaves for home,
 * /output shows the last tool output in place, /context opens the context's breakdown at the ring by Send, and /diff
 * the Changes pane. /connect would take a provider key: in the desktop app (`inApp`) it goes to Settings' Keys, where
 * one is stored in the Keychain; on the cloud engine a key is a server secret, so the page says where it is set.
 */
export function surfaceAction(surface: string, arg?: string, inApp = false): SurfaceAction {
  switch (surface) {
    case 'settings':
      return { go: { page: 'settings' } };
    case 'home':
      return { go: { page: 'home' } };
    case 'output':
    case 'context':
    case 'changes':
      return { show: surface };
    case 'connect': {
      if (inApp) return { go: { page: 'settings', section: 'Keys' } };
      const key = `${(arg || 'openrouter').toUpperCase()}_API_KEY`;
      return {
        error: `The model key is a secret on the server. Set it there with fly secrets set ${key}=… and restart Quail.`,
      };
    }
    default:
      return { error: `The page can't open ${surface}. Run the command in the terminal.` };
  }
}

/**
 * The highest frame number whose effect this page has already acted on, for the conversation it shows. The frame
 * numbers of one conversation mean nothing in another (each counts from 1), so when the page moves to a new
 * conversation the floor starts again from the frames that conversation had already replayed (`replayed`), and an
 * effect that was replayed on reopening still does not run twice.
 */
export function effectFloor(
  seen: { sessionId: string; seq: number },
  sessionId: string,
  replayed: number,
): { sessionId: string; seq: number } {
  return seen.sessionId === sessionId ? seen : { sessionId, seq: replayed };
}
