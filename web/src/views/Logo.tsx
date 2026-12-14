import type { ReactNode } from 'react';
import { LOGO, LOGO_HEIGHT, LOGO_WIDTH } from '../logo';

/**
 * The logo's sizes, by height: md is 48px (the sidebar heading, where the letter then stands on the title line beside
 * the name) and sm 32px (the collapsed rail and the phone bar). The sizes live in the Frame section of app.css.
 */
export type LogoSize = 'sm' | 'md';

/**
 * Quail's logo (logo.ts) in the colour of the text around it, so it follows the theme. It is decoration (the name
 * beside it, or the link's label in the rail, says what it is), so it is hidden from screen readers. With `working`
 * the topknot nods, to show the conversation on screen is working.
 */
export function Logo({ size = 'sm', working = false }: { size?: LogoSize; working?: boolean }): ReactNode {
  return (
    <svg
      className={working ? `logo logo-${size} logo-working` : `logo logo-${size}`}
      viewBox={`0 0 ${LOGO_WIDTH} ${LOGO_HEIGHT}`}
      fill="currentColor"
      aria-hidden="true"
      focusable="false"
    >
      <path className="logo-plume" d={LOGO.plume} />
      <path d={LOGO.letter} />
      {LOGO.wing.map((d) => (
        <path key={d} d={d} />
      ))}
      <path d={LOGO.eye} />
    </svg>
  );
}
