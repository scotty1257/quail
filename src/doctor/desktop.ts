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
    fix: 'Check that zsh -ilc env finishes within 5 seconds, then quit and reopen Quail.',
  };
}
