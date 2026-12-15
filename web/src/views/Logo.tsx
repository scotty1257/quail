import type { ReactNode } from 'react';
import { LOGO, LOGO_HEIGHT, LOGO_WIDTH, LOGO_WORD, WORDMARK_WIDTH } from '../logo';

/**
 * The logo's sizes, by height: md is 48px (the sidebar heading, where the letter then stands on the title line) and sm
 * 32px (the collapsed rail and the phone bar). The sizes live in the Frame section of app.css.
 */
export type LogoSize = 'sm' | 'md';

/**
 * Quail's logo (logo.ts) in the colour of the text around it, so it follows the theme. With `word` the rest of the
 * name follows the letter, so it spells Quail. It is decoration (the link's text or label says what it is), so it is
 * hidden from screen readers. With `working` the topknot nods, to show the conversation on screen is working.
 */
export function Logo({
  size = 'sm',
  word = false,
  working = false,
}: {
  size?: LogoSize;
  word?: boolean;
  working?: boolean;
}): ReactNode {
  const classes = ['logo', `logo-${size}`, word && 'logo-word', working && 'logo-working'].filter(Boolean);
  return (
    <svg
      className={classes.join(' ')}
      viewBox={`0 0 ${word ? WORDMARK_WIDTH : LOGO_WIDTH} ${LOGO_HEIGHT}`}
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
      {word && <path d={LOGO_WORD} />}
    </svg>
  );
}
