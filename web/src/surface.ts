import type { Route } from './router';

/** What the page does when a command asks it to open something (a client.effect `open`). */
export type SurfaceAction = { go: Route } | { show: 'output' } | { error: string };

/**
 * The page's answer to a command's `open`: /settings goes to the Settings page, /exit (`home`) leaves for home,
 * /output shows the last tool output in place. /connect would take a provider key, which on the cloud engine is a
 * server secret, so the page says where it is set instead.
 */
export function surfaceAction(surface: string, arg?: string): SurfaceAction {
  switch (surface) {
    case 'settings':
      return { go: { page: 'settings' } };
    case 'home':
      return { go: { page: 'home' } };
    case 'output':
      return { show: 'output' };
    case 'connect': {
      const key = `${(arg || 'openrouter').toUpperCase()}_API_KEY`;
      return {
        error: `The model key is a secret on the server. Set it there with fly secrets set ${key}=… and restart quail.`,
      };
    }
    default:
      return { error: `The page can't open ${surface}. Run the command in the terminal.` };
  }
}
