import { adoptHtml, describeElement } from './insert';
import { type FromShell, readToShell } from './messages';

/** How the element the owner points at is marked: 2 px, in a blue that reads on light and dark mockups. */
export const POINT_OUTLINE = '2px solid #0a84ff';

/**
 * The frame shell: the script inlined into mockup-frame.html (scripts/web-build.mjs bundles it and calls it with the
 * frame's window), which runs before any mockup does. It takes one version's HTML from the pane, draws it into its own
 * document, and reports what the owner points at. It talks only to the window that framed it, and takes only
 * messages from that window that readToShell accepts. The frame's origin is opaque and nothing it sends is secret, so
 * it posts with target origin '*'; the pane checks the source and the shape of everything it hears (acceptFromFrame).
 *
 * The frame never navigates: link clicks and form submits are cancelled. One `show` per frame: the pane makes a fresh
 * frame for each version, so no mockup's globals leak into another.
 */
export function startShell(win: Window & typeof globalThis): void {
  // Kept now, before a mockup's script could shadow `parent`.
  const parentWindow = win.parent;
  const doc = win.document;
  const post = (message: FromShell) => parentWindow.postMessage(message, '*');
  let shown = false;
  let pointing = false;
  let marked: { style: CSSStyleDeclaration; outline: string } | undefined;

  const unmark = () => {
    if (marked) marked.style.outline = marked.outline;
    marked = undefined;
  };

  const show = (html: string, width: number) => {
    const setWidth = () => doc.documentElement.style.setProperty('width', `${width}px`);
    setWidth();
    adoptHtml(doc, new win.DOMParser().parseFromString(html, 'text/html'));
    // The mockup's <html style> may have replaced it.
    setWidth();
    win.requestAnimationFrame(() =>
      win.requestAnimationFrame(() =>
        post({ type: 'shown', height: Math.ceil(doc.documentElement.scrollHeight || 0) }),
      ),
    );
  };

  win.addEventListener('message', (event) => {
    if (event.source !== parentWindow) return;
    const message = readToShell(event.data);
    if (message?.type === 'show' && !shown) {
      shown = true;
      show(message.html, message.width);
    } else if (message?.type === 'point') {
      pointing = message.on;
      if (!pointing) unmark();
    }
  });

  win.addEventListener(
    'click',
    (event) => {
      const el = elementOf(event.target);
      if (!el) return;
      if (pointing) {
        event.preventDefault();
        event.stopImmediatePropagation();
        unmark();
        const style = (el as HTMLElement).style;
        if (style) {
          marked = { style, outline: style.outline };
          style.outline = POINT_OUTLINE;
        }
        post({ type: 'pointed', ...describeElement(el) });
        return;
      }
      if (el.closest('a[href], area[href]')) event.preventDefault();
    },
    true,
  );
  win.addEventListener('submit', (event) => event.preventDefault(), true);

  post({ type: 'ready' });
}

/** The element an event targets, or undefined for anything else (a text node, the window). */
function elementOf(target: EventTarget | null): Element | undefined {
  return (target as Node | null)?.nodeType === 1 ? (target as Element) : undefined;
}
