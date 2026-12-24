import { inTerminalPane } from '../advice';
import type { Check } from './check';

/**
 * The desktop app's login-shell read. The app sets QUAIL_DESKTOP_ENV=fallback when it couldn't get your shell's
 * environment; the check is absent in a terminal and when the read worked.
 */
export function desktopEnvCheck(): Check | undefined {
  if (process.env.QUAIL_DESKTOP_ENV !== 'fallback') return undefined;
  return {
    name: 'Shell environment',
    status: 'warn',
    detail: "Quail couldn't read your login shell's environment, so keys exported in ~/.zshrc are missing.",
    fix: `Run ${inTerminalPane('zsh -ilc env')}: it must finish within 5 seconds. Then quit and reopen Quail.`,
  };
}
