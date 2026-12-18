/** The CSS height for a visual viewport height, or undefined when the browser reports none. */
export function viewportHeight(height: number | undefined): string | undefined {
  return height === undefined ? undefined : `${height}px`;
}

/**
 * The visual viewport height, in CSS pixels, under which the page counts as short: a phone with its keyboard up (a
 * 390×844 phone shows about 420px then, the smallest about 360px), where the composer folds its status row away so a
 * docked approval keeps its buttons in view. A laptop's window, or a phone with its keyboard down, is taller.
 */
export const SHORT_VIEWPORT_PX = 560;

/** Whether a visual viewport this tall is short (SHORT_VIEWPORT_PX); a browser that reports no height is not. */
export function isShortViewport(height: number | undefined): boolean {
  return height !== undefined && height < SHORT_VIEWPORT_PX;
}

/**
 * Keeps --viewport-height at the visual viewport's height, so the composer stays above a phone's on-screen keyboard
 * (100dvh does not shrink for it), and marks the page data-short-viewport while that height is short
 * (isShortViewport), which a media query can't tell: iOS shrinks the visual viewport for the keyboard, not the layout
 * one. Returns a function that stops tracking; does nothing where visualViewport is missing. It sets a custom property
 * through the CSSOM, which the CSP (style-src 'self') allows.
 */
export function trackViewport(): () => void {
  const viewport = window.visualViewport;
  if (!viewport) return () => {};
  const update = () => {
    const height = viewportHeight(viewport.height);
    const root = document.documentElement;
    if (height) root.style.setProperty('--viewport-height', height);
    root.toggleAttribute('data-short-viewport', isShortViewport(viewport.height));
  };
  update();
  viewport.addEventListener('resize', update);
  return () => viewport.removeEventListener('resize', update);
}
