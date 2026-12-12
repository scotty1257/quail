import { Theme } from '@astryxdesign/core/theme';
import { neutralTheme } from '@astryxdesign/theme-neutral/built';
import type { ReactNode } from 'react';
import { useTheme } from '../theme';

/**
 * Wraps a page in Astryx's neutral theme, in the stored light or dark mode. Everything main.tsx renders (the app, the
 * sign-in page and enrolment) goes inside it, since Astryx components read their tokens from the theme it sets.
 */
export function Root({ children }: { children: ReactNode }): ReactNode {
  return (
    <Theme theme={neutralTheme} mode={useTheme()}>
      {children}
    </Theme>
  );
}
