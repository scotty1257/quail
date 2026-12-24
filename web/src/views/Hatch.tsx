import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { EGG_H, EGG_W } from '../../../src/art/egg';
import { duration } from '../../../src/util/duration';
import { CAP_ROWS, CHICK_W, chickRgba, eggRows } from '../pixel/chick';
import { eggRgba } from '../pixel/Egg';
import { useReducedMotion } from '../pixel/frame';
import { useTheme } from '../theme';

/** How long the hatched line stays before it fades out. */
const HATCH_SHOW_MS = 4000;

/** A canvas of its own width and height holding `bytes`, drawn before paint. Decoration, so hidden from screen readers. */
function Pixels({ className, bytes, width }: { className: string; bytes: Uint8ClampedArray; width: number }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const height = bytes.length / 4 / width;
  useLayoutEffect(() => {
    canvas.current
      ?.getContext('2d')
      ?.putImageData(new ImageData(bytes as Uint8ClampedArray<ArrayBuffer>, width, height), 0, 0);
  }, [bytes, width, height]);
  // biome-ignore lint/a11y/noAriaHiddenOnFocusable: a plain canvas with no fallback content takes no focus; it is decoration.
  return <canvas ref={canvas} className={className} width={width} height={height} aria-hidden="true" />;
}

/**
 * The finished long task: the speckled egg wobbles, its cap (the top five art rows) lifts away and a pixel chick pops
 * up, beside "Done in 41.0 s", written as every time on the page is (the terminal packs the unit on: "41.0s"). The
 * egg is drawn fully speckled, where the busy egg left off after at least one cycle. Under Reduce Motion it is only
 * the line. Not a live region: the announcer (announcer.ts) tells a screen reader that quail finished and how long it
 * took, once. The art is hidden from it.
 */
export function Hatch({ seconds }: { seconds: number }): ReactNode {
  const light = useTheme() === 'light';
  const reduced = useReducedMotion();
  const text = `Done in ${duration(seconds, 'spaced')}`;
  if (reduced) {
    return <p className="done-line">{text}</p>;
  }
  const egg = eggRgba(light);
  return (
    <p className="done-line">
      <span className="hatch-egg hatch-wobble" aria-hidden="true">
        <Pixels className="hatch-base" bytes={eggRows(egg, CAP_ROWS, EGG_H)} width={EGG_W} />
        <Pixels className="hatch-chick" bytes={chickRgba(light)} width={CHICK_W} />
        <Pixels className="hatch-cap" bytes={eggRows(egg, 0, CAP_ROWS)} width={EGG_W} />
      </span>
      {text}
    </p>
  );
}

/**
 * Shows the hatch for HATCH_SHOW_MS, fades it out, then says it is done so the page can drop it. Under Reduce Motion
 * the line goes without a fade (the stylesheet turns the transition off).
 */
export function HatchHold({ seconds, onDone }: { seconds: number; onDone: () => void }): ReactNode {
  const [leaving, setLeaving] = useState(false);
  useEffect(() => {
    const leave = setTimeout(() => setLeaving(true), HATCH_SHOW_MS);
    return () => clearTimeout(leave);
  }, []);
  useEffect(() => {
    if (!leaving) return;
    const fade = Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--quail-fade-out'));
    const gone = setTimeout(onDone, Number.isFinite(fade) ? fade : 160);
    return () => clearTimeout(gone);
  }, [leaving, onDone]);
  return (
    <div className={leaving ? 'hatch-hold hatch-leaving' : 'hatch-hold'}>
      <Hatch seconds={seconds} />
    </div>
  );
}
