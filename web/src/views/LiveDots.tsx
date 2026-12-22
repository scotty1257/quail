import type { ReactNode } from 'react';

/**
 * The mark of quail at work: three small dots that pulse in turn, before the words that say on what. The stylesheet
 * moves them (and holds them still under Reduce Motion); a screen reader skips them and hears the words beside them.
 */
export function LiveDots(): ReactNode {
  return (
    <span className="thinking-dots" aria-hidden="true">
      <span />
      <span />
      <span />
    </span>
  );
}
