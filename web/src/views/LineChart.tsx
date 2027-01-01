import {
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
  type RefObject,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { keyedIndex, nearestIndex, nearestPlace, xOf } from '../chart';
import { useWidth } from '../usewidth';

/** The space around a chart's lines, in CSS pixels: room for its scale, its dates and the crosshair's words. */
export interface ChartInsets {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

/** The box a chart's lines are drawn in, and the point the crosshair is on; `at` is null while there is none. */
export interface Plot {
  w: number;
  h: number;
  at: number | null;
}

/** The least space between the crosshair's words and the chart's edge or, beside it, the crosshair. */
const TIP_GAP = 4;
const TIP_BESIDE = 12;

/**
 * Places the words by a crosshair that stands `x` from the left of a chart `width` wide: over it, or beside it on the
 * side with room. Their width is known only once they are drawn, so they are placed before the frame is painted.
 */
export function useTipPlace(tip: RefObject<HTMLElement | null>, x: number | null, width: number, isBeside: boolean) {
  useLayoutEffect(() => {
    const el = tip.current;
    if (!el || x === null) return;
    const own = el.offsetWidth;
    const right = x + TIP_BESIDE;
    const beside = right + own < width ? right : x - TIP_BESIDE - own;
    const left = isBeside ? beside : x - own / 2;
    el.style.left = `${Math.max(TIP_GAP, Math.min(width - own - TIP_GAP, left))}px`;
  });
}

/**
 * A chart of `count` points, evenly spaced unless `places` says where, with a crosshair, which follows the pointer or,
 * with the chart focused, the arrow keys, Home and End; Escape puts it away. What is drawn is the caller's (`children`,
 * inside the insets) and so are the words by the crosshair (`tip`) and those a screen reader hears for a point
 * (`said`): to it the chart is a slider over the points, and the drawing is hidden.
 */
export function LineChart({
  label,
  count,
  height,
  insets,
  said,
  tip,
  tipBeside = false,
  places,
  children,
}: {
  label: string;
  count: number;
  height: number;
  insets: ChartInsets;
  said: (i: number) => string;
  tip: (i: number) => ReactNode;
  /** Draw the words beside the crosshair, clear of the marks on it, instead of centred over it. */
  tipBeside?: boolean;
  /** How far along the plot each point stands, from 0 to 1, lowest first. */
  places?: readonly number[];
  children: (plot: Plot) => ReactNode;
}): ReactNode {
  const box = useRef<HTMLDivElement>(null);
  const tipBox = useRef<HTMLDivElement>(null);
  const width = useWidth(box);
  const [picked, setPicked] = useState<number | null>(null);
  // A range switched under the crosshair can have fewer points.
  const at = picked === null || picked >= count ? null : picked;
  const w = Math.max(1, width - insets.left - insets.right);
  const h = height - insets.top - insets.bottom;
  const crosshairX = at === null ? null : insets.left + (places ? places[at] * w : xOf(at, w, count));

  useTipPlace(tipBox, crosshairX, width, tipBeside);

  const follow = (e: PointerEvent<HTMLDivElement>) => {
    const x = e.clientX - e.currentTarget.getBoundingClientRect().left - insets.left;
    setPicked(places ? nearestPlace(x / w, places) : nearestIndex(x, w, count));
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Escape' && at !== null) {
      e.preventDefault();
      setPicked(null);
      return;
    }
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const to = keyedIndex(e.key, e.shiftKey, at ?? count - 1, count);
    if (to === undefined) return;
    e.preventDefault();
    setPicked(to);
  };
  const read = at ?? count - 1;

  return (
    <div
      ref={box}
      className="finance-chart"
      role="slider"
      tabIndex={0}
      aria-label={label}
      aria-orientation="horizontal"
      aria-valuemin={0}
      aria-valuemax={count - 1}
      aria-valuenow={read}
      aria-valuetext={said(read)}
      // With the crosshair out, Escape is the chart's: it puts it away and does not stop the turn (escape.ts).
      data-keeps-escape={at === null ? undefined : ''}
      onPointerDown={follow}
      onPointerMove={follow}
      onPointerLeave={() => setPicked(null)}
      onFocus={(e) => {
        if (e.currentTarget.matches(':focus-visible')) setPicked(read);
      }}
      onBlur={() => setPicked(null)}
      onKeyDown={onKeyDown}
    >
      <svg height={height} viewBox={`0 0 ${width} ${height}`} aria-hidden="true">
        <g transform={`translate(${insets.left} ${insets.top})`}>{children({ w, h, at })}</g>
      </svg>
      {at !== null && (
        <div ref={tipBox} className="finance-tip" aria-hidden="true">
          {tip(at)}
        </div>
      )}
    </div>
  );
}

/** A date under each of `indexes`, leaving out one that would run past an end of the plot. */
export function DateAxis({
  indexes,
  words,
  plot,
  y,
}: {
  indexes: readonly number[];
  words: readonly string[];
  plot: Plot;
  y: number;
}): ReactNode {
  const HALF_WORD = 20;
  return indexes
    .map((i) => ({ i, x: xOf(i, plot.w, words.length) }))
    .filter(({ x }) => x >= HALF_WORD / 2 && x <= plot.w - HALF_WORD)
    .map(({ i, x }) => (
      <text key={i} x={x} y={y} textAnchor="middle">
        {words[i]}
      </text>
    ));
}
