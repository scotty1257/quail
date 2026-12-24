import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { type Letter, MAX_PICTURE_HEIGHT, WIDTHS, type WidthName } from '../../../src/mockup/limits';
import { boxSize } from '../mockup/layout';
import type { MockupSource } from '../mockup/link';
import { frameReader, MOCKUP_FRAME_PATH, type ToShell } from '../mockup/messages';
import { PICTURE_TAKER_TIMEOUT_MS } from '../mockup/pictures';

/**
 * How tall a frame is drawn before its shell says how tall the page is, in CSS pixels. As short as can be: the shell
 * measures the document's scrollHeight, which is never less than the frame's own height, so a taller first frame
 * would make every short mockup report that height and sit in empty space.
 */
const FIRST_HEIGHT = 1;

/**
 * What a page with no background of its own is drawn on: white, as in a browser's window and in the picture the model
 * gets (draw.ts), whatever the pane's theme. Without it the pane's own fill shows through the frame.
 */
const PAPER = '#fff';

/** What a frame says while its page is on its way, or why it can't be shown. */
type Loading = { page?: { html: string; width: WidthName }; error?: string };

/**
 * One version of a mockup, drawn in the sandboxed frame shell (web/mockup-frame.html) at its own width and scaled
 * by `scale` as a whole. A fresh frame per version (keyed on set, letter and changedAt by the caller), so no
 * mockup's script or globals outlive it.
 *
 * The trust boundary: the <iframe> is `sandbox="allow-scripts"` and nothing more (no same origin, forms, popups or
 * navigation), and its document comes with its own headers from MOCKUP_FRAME_PATH, which in the Quail app must be
 * exactly that path (electron/scheme.ts refuses any other frame). Everything the frame says is data the model wrote:
 * a message is taken only from this frame's own window and only in the shapes acceptFromFrame allows, and a point
 * only while the owner has Point on. A point is passed to `onPointed`, which the pane sends as the page's words;
 * nothing the frame sends picks, keeps or writes.
 */
export function MockupFrame({
  source,
  set,
  letter,
  changedAt,
  scale,
  pointing = false,
  onPointed,
  title,
}: {
  source: MockupSource;
  set: string;
  letter: Letter;
  changedAt: number;
  scale: number;
  pointing?: boolean;
  onPointed?: (el: { tag: string; text: string; path: string }) => void;
  /** The frame's accessible name, as "login form B". */
  title: string;
}): ReactNode {
  const frame = useRef<HTMLIFrameElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const [loading, setLoading] = useState<Loading>({});
  const [ready, setReady] = useState(false);
  /** The page's height as its shell measured it; undefined until it has. */
  const [measured, setMeasured] = useState<number>();
  /** The page has had as long as a picture of it gets, and its shell has still not said how tall it is. */
  const [stuck, setStuck] = useState(false);
  const height = measured ?? FIRST_HEIGHT;
  // The listener's reader, one per frame. It holds the Point gate itself and closes it the moment a point arrives, so
  // a script that posts points in a loop gets one through per press of Point, whatever React has rendered.
  const reader = useRef<ReturnType<typeof frameReader>>(undefined);
  reader.current ??= frameReader(() => frame.current?.contentWindow ?? null);
  useLayoutEffect(() => {
    reader.current?.setPointing(pointing);
  }, [pointing]);
  const pointed = useRef(onPointed);
  pointed.current = onPointed;

  useEffect(() => {
    let stale = false;
    source.fetchHtml(set, letter, changedAt).then(
      (page) => {
        if (!stale) setLoading({ page });
      },
      (e: unknown) => {
        if (!stale) setLoading({ error: e instanceof Error ? e.message : String(e) });
      },
    );
    return () => {
      stale = true;
    };
  }, [source, set, letter, changedAt]);

  // Before the frame can load: its shell says `ready` once, as soon as its script runs.
  useLayoutEffect(() => {
    const listen = (e: MessageEvent) => {
      const message = reader.current?.read(e);
      if (message?.type === 'ready') setReady(true);
      else if (message?.type === 'shown')
        setMeasured(Math.max(1, Math.min(Math.ceil(message.height), MAX_PICTURE_HEIGHT)));
      else if (message?.type === 'pointed')
        pointed.current?.({ tag: message.tag, text: message.text, path: message.path });
    };
    window.addEventListener('message', listen);
    return () => window.removeEventListener('message', listen);
  }, []);

  const post = (message: ToShell) => frame.current?.contentWindow?.postMessage(message, '*');
  const page = loading.page;
  const width = WIDTHS[page?.width ?? 'desktop'];

  // The page goes in once both the shell is listening and the page has arrived; the shell takes one show per frame.
  // biome-ignore lint/correctness/useExhaustiveDependencies: post reads the frame's ref, which is the same each render.
  useEffect(() => {
    if (ready && page) post({ type: 'show', html: page.html, width: WIDTHS[page.width] });
  }, [ready, page]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: as above.
  useEffect(() => {
    if (ready) post({ type: 'point', on: pointing });
  }, [ready, pointing]);

  // A page whose script never ends never reports: say so when the model is told the same (PictureTaker).
  const waiting = page !== undefined && measured === undefined;
  useEffect(() => {
    if (!waiting) return;
    const timer = setTimeout(() => setStuck(true), PICTURE_TAKER_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [waiting]);

  // Sizes and a colour that come from the page: set through CSSOM, since the page's policy refuses style attributes.
  useEffect(() => {
    const f = frame.current;
    const b = box.current;
    if (!f || !b) return;
    f.style.setProperty('width', `${width}px`);
    f.style.setProperty('height', `${height}px`);
    f.style.setProperty('transform', `scale(${scale})`);
    f.style.setProperty('background-color', PAPER);
    const size = boxSize(width, height, scale);
    b.style.setProperty('width', `${size.width}px`);
    b.style.setProperty('height', `${size.height}px`);
  }, [width, height, scale]);

  if (loading.error)
    return (
      <p className="mockup-note mockup-error" role="alert">
        {title} could not be read: {loading.error}
      </p>
    );
  return (
    <>
      <div className={pointing ? 'mockup-box mockup-pointing' : 'mockup-box'} ref={box} aria-busy={!page}>
        <iframe ref={frame} className="mockup-frame" title={title} src={MOCKUP_FRAME_PATH} sandbox="allow-scripts" />
      </div>
      {stuck && waiting && (
        <p className="mockup-note mockup-error" role="alert">
          {title} did not finish drawing. A script in one of these mockups may never end: ask for it again.
        </p>
      )}
    </>
  );
}
