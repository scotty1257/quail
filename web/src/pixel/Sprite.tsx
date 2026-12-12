import { FEATHERS_DARK, FEATHERS_LIGHT, pixelRuns, SPRITE } from '../../../src/art/sprite';
import { useTheme } from '../theme';

const RUNS = pixelRuns(SPRITE);

/** The terminal's quail, one rect per run of a colour. The stylesheet sizes it in whole-pixel multiples; `className` picks the size (see Bird). */
export function Sprite({ className }: { className?: string }) {
  const feathers = useTheme() === 'light' ? FEATHERS_LIGHT : FEATHERS_DARK;
  return (
    <svg
      className={className ? `pixel-sprite ${className}` : 'pixel-sprite'}
      viewBox="0 0 20 16"
      shapeRendering="crispEdges"
      aria-hidden="true"
      focusable="false"
    >
      {RUNS.map((r) => (
        <rect key={`${r.x},${r.y}`} x={r.x} y={r.y} width={r.w} height={1} fill={feathers[r.ch]} />
      ))}
    </svg>
  );
}
