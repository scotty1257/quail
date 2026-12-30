import { parseRoute, type Route } from './router';

/** What the page does when a command asks it to open something (a client.effect `open`). */
export type SurfaceAction = { go: Route } | { show: 'output' | 'context' | 'changes' | 'tune' } | { error: string };

/**
 * The page's answer to a command's `open`: /settings goes to the Settings page, /exit (`home`) leaves for home,
 * /output shows the last tool output in place, /context opens the context's breakdown at the ring by Send, /diff the
 * Changes pane, /tune the dialog of the model's values, and /assistant the Assistant page. /connect takes a provider key in the desktop app alone
 * (`inApp`): Settings' Keys, where one is stored in the Keychain. On quail web the engine answers it itself
 * (src/llm/keyadvice.ts). /fork goes to the copy it made (`conversation`, whose id is `arg`), as an address naming it
 * would.
 */
export function surfaceAction(surface: string, inApp = false, arg = ''): SurfaceAction {
  switch (surface) {
    case 'conversation': {
      const copy = parseRoute(`/c/${arg}`);
      if (copy.page === 'conversation') return { go: copy };
      break;
    }
    case 'settings':
      return { go: { page: 'settings' } };
    case 'home':
      return { go: { page: 'home' } };
    case 'assistant':
      return { go: { page: 'assistant' } };
    case 'output':
    case 'context':
    case 'changes':
    case 'tune':
      return { show: surface };
    case 'connect':
      if (inApp) return { go: { page: 'settings', section: 'Keys' } };
  }
  return { error: `The page can't open ${surface}. Run the command in the terminal.` };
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
