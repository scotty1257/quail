import { type Drawn, drawPicture } from './draw';
import { adoptHtml, appendHtml, describeElement, removeUnwanted } from './insert';
import { type FromShell, readToShell } from './messages';
import { type OutlineSource, outlineOf } from './outline';

/** How the element the owner points at is marked: 2 px, in a blue that reads on light and dark mockups. */
export const POINT_OUTLINE = '2px solid #0a84ff';

/**
 * The WebRTC constructors the shell takes from the frame's window before any mockup runs. WebRTC is outside the page's
 * Content-Security-Policy: a peer connection to a STUN or TURN server would carry data out of a frame that otherwise
 * has no network. A speed bump, with the others: the Quail app also refuses UDP that is not proxied (electron/main.ts),
 * and nested frames, which would bring fresh constructors, are removed (insert.ts).
 */
export const RTC_NAMES = [
  'RTCPeerConnection',
  'webkitRTCPeerConnection',
  'RTCDataChannel',
  'RTCSessionDescription',
  'RTCIceCandidate',
] as const;

/**
 * How long the shell waits for the browser to draw the frame before it goes on without. A browser runs no animation
 * frames in a frame nobody can see (scrolled out of view, a covered window, a tab in the background), but the page is
 * laid out all the same, so it can be measured and its picture drawn.
 */
const UNDRAWN_WAIT_MS = 500;

/**
 * The frame shell: the script inlined into mockup-frame.html (scripts/web-build.mjs bundles it and calls it with the
 * frame's window), which runs before any mockup does. It takes one version's HTML from the pane, draws it into its own
 * document, and reports what the owner points at. It talks only to the window that framed it, and takes only
 * messages from that window that readToShell accepts. The frame's origin is opaque and nothing it sends is secret, so
 * it posts with target origin '*'; the pane checks the source and the shape of everything it hears (acceptFromFrame).
 *
 * The frame never navigates: link clicks and form submits are cancelled. One `show` per frame: the pane makes a fresh
 * frame for each version, so no mockup's globals leak into another. Once shown, it answers `outline` and `picture`
 * with its own document's outline and picture (outline.ts, draw.ts), each under the id it was asked with; a mockup's
 * script can post the same answers, so the pane passes them on as the page's words and the engine checks the PNG.
 *
 * `draw` is drawPicture; a test passes its own, since drawing needs a real browser.
 */
export function startShell(
  win: Window & typeof globalThis,
  draw: (doc: Document, width: number, height: number, maxChars: number) => Promise<Drawn> = drawPicture,
): void {
  // Kept now, before a mockup's script could put its own in their place: the page would never be measured or drawn.
  const parentWindow = win.parent;
  const setTimer = win.setTimeout.bind(win);
  const clearTimer = win.clearTimeout.bind(win);
  const onFrame = win.requestAnimationFrame.bind(win);
  const doc = win.document;
  for (const name of RTC_NAMES) fix(win, name, undefined);
  keepDocument(win);
  // A frame, embed or refresh a mockup's script adds later goes as soon as it is added.
  new win.MutationObserver((records) => {
    for (const record of records) for (const node of record.addedNodes) removeUnwanted(node);
  }).observe(doc.documentElement, { childList: true, subtree: true });
  const post = (message: FromShell) => parentWindow.postMessage(message, '*');
  /** The width the version is drawn at, once shown. */
  let shownWidth: number | undefined;
  /**
   * The page's height as measured for `shown`, while the frame was still 1 px tall. Pictures and outlines use it, not a
   * later scrollHeight: once the pane sizes the frame, scrollHeight is never less than the frame's viewport, which
   * Chromium can make taller than the frame (measured twice the frame's height), adding blank space under the page.
   */
  let shownHeight = 0;
  let pointing = false;
  let marked: { style: CSSStyleDeclaration; outline: string } | undefined;

  const unmark = () => {
    if (marked) marked.style.outline = marked.outline;
    marked = undefined;
  };

  /** Runs `fn` once, when the page has been laid out and drawn at the size the pane last gave the frame. */
  const afterLayout = (fn: () => void) => {
    let done = false;
    const once = () => {
      if (done) return;
      done = true;
      clearTimer(undrawn);
      fn();
    };
    const undrawn = setTimer(once, UNDRAWN_WAIT_MS);
    onFrame(() => onFrame(once));
  };

  const show = (html: string, width: number) => {
    const setWidth = () => doc.documentElement.style.setProperty('width', `${width}px`);
    setWidth();
    adoptHtml(doc, new win.DOMParser().parseFromString(html, 'text/html'));
    // The mockup's <html style> may have replaced it.
    setWidth();
    afterLayout(() => {
      shownHeight = Math.ceil(doc.documentElement.scrollHeight || 0);
      post({ type: 'shown', height: shownHeight });
    });
  };

  const answerOutline = (id: string, width: number) =>
    afterLayout(() => {
      const page = { width, height: shownHeight };
      post({ type: 'outline', id, text: outlineOf(doc.body as unknown as OutlineSource, page) });
    });

  const answerPicture = (id: string, width: number, maxChars: number) =>
    afterLayout(() => {
      draw(doc, width, shownHeight, maxChars).then(
        (drawn) => post({ type: 'picture', id, ...drawn }),
        () => post({ type: 'picture', id, error: 'the picture could not be drawn' }),
      );
    });

  win.addEventListener('message', (event) => {
    // Only what the parent posted: not an event a mockup's script made and dispatched itself.
    if (!event.isTrusted || event.source !== parentWindow) return;
    const message = readToShell(event.data);
    if (message?.type === 'show' && shownWidth === undefined) {
      shownWidth = message.width;
      show(message.html, message.width);
    } else if (message?.type === 'point') {
      pointing = message.on;
      if (!pointing) unmark();
    } else if (message?.type === 'outline' && shownWidth !== undefined) {
      answerOutline(message.id, shownWidth);
    } else if (message?.type === 'picture' && shownWidth !== undefined) {
      answerPicture(message.id, shownWidth, message.maxChars);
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

/**
 * Makes document.open do nothing and document.write (and writeln) add its HTML to the end of the body, as appendHtml
 * does: the real ones would replace the document, and the shell's listeners with it.
 */
function keepDocument(win: Window & typeof globalThis): void {
  const doc = win.document;
  const write = (...text: string[]) => appendHtml(doc, new win.DOMParser().parseFromString(text.join(''), 'text/html'));
  fix(doc, 'open', () => doc);
  fix(doc, 'write', write);
  fix(doc, 'writeln', (...text: string[]) => write(...text, '\n'));
}

/** Sets `name` on `target` to `value` so that a mockup's script can neither change nor delete it. */
function fix(target: object, name: string, value: unknown): void {
  Object.defineProperty(target, name, { value, writable: false, configurable: false, enumerable: false });
}

/** The element an event targets, or undefined for anything else (a text node, the window). */
function elementOf(target: EventTarget | null): Element | undefined {
  return (target as Node | null)?.nodeType === 1 ? (target as Element) : undefined;
}
