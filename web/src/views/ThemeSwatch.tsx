import type { ReactNode } from 'react';
import { pagePalette, type Scheme, type ThemeName } from '../../../src/art/pagethemes';

/**
 * A theme's colours at the size of an icon, beside its name in Settings: its page, with its ink, its accent, its green
 * and the colour of code mode in quarters on it. Drawn with SVG fills, since the page's policy allows no style attribute in markup.
 */
export function ThemeSwatch({ scheme, name }: { scheme: Scheme; name: ThemeName }): ReactNode {
  const { roles, modes } = pagePalette(scheme, name);
  const dots = [roles.ink, roles.accent, roles.ok, modes.code];
  return (
    <svg className="theme-swatch" viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
      <rect x="0.5" y="0.5" width="15" height="15" rx="4" fill={roles.page} stroke={roles.muted} />
      {dots.map((fill, i) => (
        <circle key={i} cx={i % 2 ? 11 : 5} cy={i < 2 ? 5 : 11} r="2" fill={fill} />
      ))}
    </svg>
  );
}
