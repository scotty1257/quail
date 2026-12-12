/** The CSS height for a visual viewport height, or undefined when the browser reports none. */
export function viewportHeight(height: number | undefined): string | undefined {
  return height === undefined ? undefined : `${height}px`;
}

/**
 * Keeps --viewport-height at the visual viewport's height, so the composer stays above a phone's on-screen keyboard
 * (100dvh does not shrink for it). Returns a function that stops tracking; does nothing where visualViewport is
 * missing. It sets a custom property through the CSSOM, which the CSP (style-src 'self') allows.
 */
export function trackViewport(): () => void {
  const viewport = window.visualViewport;
  if (!viewport) return () => {};
  const update = () => {
    const height = viewportHeight(viewport.height);
    if (height) document.documentElement.style.setProperty('--viewport-height', height);
  };
  update();
  viewport.addEventListener('resize', update);
  return () => viewport.removeEventListener('resize', update);
}
