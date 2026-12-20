/**
 * Keeps the desktop app's Liquid Glass (electron/glass.ts) on the sidebar. The glass is a native view behind the page,
 * so the page tells the window how wide the sidebar column is whenever that changes, and that there is none (null)
 * once the sidebar is hidden or the window is too narrow for it.
 */

/** The element AppShell draws the sidebar column in: absent once the sidebar is hidden, empty-sized on a phone bar. */
export const SIDEBAR_SELECTOR = '.astryx-app-shell-sidenav';

/** The width the glass should cover: the column's, rounded, or null when there is no column at the window's left. */
export function sidebarGlassWidth(sidenav: Pick<Element, 'getBoundingClientRect'> | null): number | null {
  if (!sidenav) return null;
  const { left, width, height } = sidenav.getBoundingClientRect();
  if (left !== 0 || width <= 0 || height <= 0) return null;
  return Math.round(width);
}

/**
 * Reports the sidebar's width to `send` now and whenever it changes, and stops when the returned function is called.
 * A mutation observer finds the column again when it comes and goes; it only looks the column up, so a busy
 * conversation's stream of changes costs a selector match each, and the width is measured only when the column is
 * new or a resize observer says its size changed. A zoom keeps the width in CSS pixels but changes it in the window's
 * points, which the main process scales by (electron/glass.ts), so a change of devicePixelRatio sends the width again.
 * Otherwise `send` hears each width once.
 */
export function watchSidebarGlass(
  doc: Pick<Document, 'querySelector' | 'body'>,
  send: (width: number | null) => void,
): () => void {
  let sent: string | undefined;
  let column: Element | null = null;
  const report = () => {
    const width = sidebarGlassWidth(column);
    const key = `${width}@${globalThis.devicePixelRatio ?? 1}`;
    if (key === sent) return;
    sent = key;
    send(width);
  };
  const resize = new ResizeObserver(report);
  const find = () => {
    const found = doc.querySelector(SIDEBAR_SELECTOR);
    if (found === column) return;
    if (column) resize.unobserve(column);
    column = found;
    if (column) resize.observe(column);
    report();
  };
  const changes = new MutationObserver(find);
  changes.observe(doc.body, { childList: true, subtree: true });
  const stopZoom = onPixelRatioChange(report);
  find();
  return () => {
    changes.disconnect();
    resize.disconnect();
    stopZoom();
  };
}

/**
 * Calls `fn` whenever devicePixelRatio changes (a zoom, or the window moving to a screen of another density), and
 * returns the way to stop. A resolution query matches only the ratio it was made for, so each change makes the next.
 */
function onPixelRatioChange(fn: () => void): () => void {
  if (typeof matchMedia !== 'function') return () => {};
  let query: MediaQueryList | undefined;
  const watch = () => {
    query?.removeEventListener('change', changed);
    query = matchMedia(`(resolution: ${globalThis.devicePixelRatio ?? 1}dppx)`);
    query.addEventListener('change', changed);
  };
  const changed = () => {
    watch();
    fn();
  };
  watch();
  return () => query?.removeEventListener('change', changed);
}
