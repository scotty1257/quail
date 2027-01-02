import { type ReactNode, useMemo } from 'react';
import { pixelRuns } from '../../../src/art/sprite';
import { useTheme } from '../theme';
import { Egg } from './Egg';
import { NEST, NEST_BACK, NEST_DARK, NEST_FRONT, NEST_LIGHT } from './nest';
import { QUAIL, QUAIL_ASLEEP, QUAIL_BODY, QUAIL_DARK, QUAIL_HEAD, QUAIL_LIGHT } from './quail';

/**
 * A grid of palette characters as an SVG, one rect for each run of a colour, on a viewBox of the grid's own size: the
 * stylesheet sizes it in whole multiples of an art pixel (--quail-pixel), so its edges stay hard at any scale. It is
 * decoration, so it is hidden from screen readers; what it stands beside says what it is.
 */
export function PixelArt({
  rows,
  palette,
  className,
}: {
  rows: string[];
  palette: Record<string, string>;
  className?: string;
}): ReactNode {
  const runs = useMemo(() => pixelRuns(rows), [rows]);
  return (
    <svg
      className={className ? `pixel-art ${className}` : 'pixel-art'}
      viewBox={`0 0 ${rows[0].length} ${rows.length}`}
      shapeRendering="crispEdges"
      aria-hidden="true"
      focusable="false"
    >
      {runs.map((r) => (
        <rect key={`${r.x},${r.y}`} x={r.x} y={r.y} width={r.w} height={1} fill={palette[r.ch]} />
      ))}
    </svg>
  );
}

/** Home's quail, 40 by 32, in the theme's feathers. `className` picks its size (quail-lg). */
export function Quail({ className }: { className: string }): ReactNode {
  const palette = useTheme() === 'light' ? QUAIL_LIGHT : QUAIL_DARK;
  return <PixelArt rows={QUAIL} palette={palette} className={`pixel-quail ${className}`} />;
}

/** The same quail asleep, on the same grid, so one takes the other's place without a move. */
export function QuailAsleep({ className }: { className: string }): ReactNode {
  const palette = useTheme() === 'light' ? QUAIL_LIGHT : QUAIL_DARK;
  return <PixelArt rows={QUAIL_ASLEEP} palette={palette} className={`pixel-quail ${className}`} />;
}

/** The same quail pecking, as the small bird does (Sprite): the head, a drawing of its own, dips over the body. */
export function QuailPecking({ className }: { className: string }): ReactNode {
  const palette = useTheme() === 'light' ? QUAIL_LIGHT : QUAIL_DARK;
  return (
    <span className="quail-pecking bird-pecking">
      <PixelArt rows={QUAIL_BODY} palette={palette} className={`pixel-quail ${className}`} />
      <PixelArt rows={QUAIL_HEAD} palette={palette} className={`pixel-quail ${className} sprite-head`} />
    </span>
  );
}

/** The nest with nothing in it, for a place that has nothing yet. `className` picks its size (nest-sm). */
export function EmptyNest({ className }: { className: string }): ReactNode {
  const palette = useTheme() === 'light' ? NEST_LIGHT : NEST_DARK;
  return <PixelArt rows={NEST} palette={palette} className={`pixel-nest ${className}`} />;
}

/**
 * The nest with the egg sitting in it: the far rim, then the egg, then the near wall over the egg's lower
 * end. All three are drawn at whatever --quail-pixel the element around them sets, so they scale as one drawing.
 */
export function NestWithEgg(): ReactNode {
  const palette = useTheme() === 'light' ? NEST_LIGHT : NEST_DARK;
  return (
    <span className="nest-with-egg" aria-hidden="true">
      <PixelArt rows={NEST_BACK} palette={palette} className="pixel-nest nest-back" />
      <Egg className="nest-egg" mode="still" />
      <PixelArt rows={NEST_FRONT} palette={palette} className="pixel-nest nest-front" />
    </span>
  );
}
