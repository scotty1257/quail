import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from 'react';

/**
 * Cancels a held Enter or Space. A browser presses a focused button again on each repeat of Enter, and the page's
 * buttons keep the focus while a press is out (Astryx's isDisabled is only aria-disabled), so a held key would press
 * the same button again on whatever new sentence the reply put next to it. The kit cancels Enter's repeats itself;
 * this does not rest on that, and takes Space's too.
 */
export const dropHeldKeys = (e: Pick<ReactKeyboardEvent, 'repeat' | 'key' | 'preventDefault'>): void => {
  if (e.repeat && (e.key === 'Enter' || e.key === ' ')) e.preventDefault();
};

/** A row of the Assistant page's buttons, where a held key presses nothing twice. Every row of the page is one. */
export function ButtonRow({ children }: { children: ReactNode }): ReactNode {
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: it only cancels the repeats of its buttons' own keys.
    <div className="assistant-buttons" onKeyDown={dropHeldKeys}>
      {children}
    </div>
  );
}
