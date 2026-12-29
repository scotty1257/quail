import { Icon } from '@astryxdesign/core/Icon';
import { IconButton } from '@astryxdesign/core/IconButton';
import type { ReactNode } from 'react';
import { HalfMoon, SunLight } from '../icons';
import { getTheme, otherTheme, setTheme, useTheme } from '../theme';

/** Swaps the scheme on screen for the other and keeps it. Settings ▸ Theme goes back to following the device. */
export const toggleTheme = (): void => setTheme(otherTheme(getTheme()));

/** The conversation corner's light and dark button. It shows and names the scheme a press gives. */
export function ThemeButton(): ReactNode {
  const next = otherTheme(useTheme());
  const label = `Use ${next} mode`;
  return (
    <IconButton
      size="sm"
      variant="ghost"
      label={label}
      tooltip={label}
      icon={<Icon icon={next === 'light' ? SunLight : HalfMoon} />}
      onClick={toggleTheme}
    />
  );
}
