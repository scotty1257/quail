import { useTheme } from '../theme';
import { METER_H, METER_W, meterRects } from './meter';

/**
 * The context meter's bar with `lit` of its twenty cells filled and its frame notched at cell `notch` (where
 * compaction starts), one rect per part. The stylesheet sizes it in whole multiples of its grid; `className` picks
 * the size, as for the bird. It is decoration here: the element around it says the count to a screen reader.
 */
export function MeterBar({ lit, notch, className }: { lit: number; notch?: number; className: string }) {
  const theme = useTheme();
  return (
    <svg
      className={`pixel-meter ${className}`}
      viewBox={`0 0 ${METER_W} ${METER_H}`}
      shapeRendering="crispEdges"
      aria-hidden="true"
      focusable="false"
    >
      {meterRects(lit, theme, notch).map((r) => (
        <rect key={`${r.x},${r.y}`} x={r.x} y={r.y} width={r.w} height={r.h} fill={r.fill} />
      ))}
    </svg>
  );
}
