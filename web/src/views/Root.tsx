import { Theme } from '@astryxdesign/core/theme';
import { neutralTheme } from '@astryxdesign/theme-neutral/built';
import type { ReactNode } from 'react';
import { useThemeChoice } from '../theme';

/**
 * Wraps a page in Astryx's neutral theme, in the chosen mode: light, dark, or the device's (Astryx's 'system', which
 * draws by `prefers-color-scheme`). Everything main.tsx renders (the app, the sign-in page and enrolment) goes inside
 * it, since Astryx components read their tokens from the theme it sets.
 */
export function Root({ children }: { children: ReactNode }): ReactNode {
  return (
    <Theme theme={neutralTheme} mode={useThemeChoice()}>
      {children}
    </Theme>
  );
}
