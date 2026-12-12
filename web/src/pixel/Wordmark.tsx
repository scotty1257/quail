import { colorAt } from '../../../src/art/colour';
import { DARK_PALETTE, LIGHT_PALETTE, twilightStops } from '../../../src/art/palette';
import { pixelRuns, WORDMARK, WORDMARK_W } from '../../../src/art/sprite';
import { useTheme } from '../theme';

/** WORDMARK turned on its side, so a horizontal run in it is a vertical run of one column of the wordmark. */
const COLUMNS = Array.from({ length: WORDMARK_W }, (_, x) => WORDMARK.map((row) => row[x]).join(''));
const RUNS = pixelRuns(COLUMNS);

/** "quail" in the twilight gradient, every pixel column one colour exactly as the terminal's banner paints it. */
export function Wordmark() {
  const stops = twilightStops(useTheme() === 'light' ? LIGHT_PALETTE : DARK_PALETTE);
  return (
    <svg
      className="pixel-wordmark"
      viewBox="0 0 25 10"
      shapeRendering="crispEdges"
      aria-hidden="true"
      focusable="false"
    >
      {/* In the transposed rows, y is the wordmark's column and x its row. */}
      {RUNS.map((r) => (
        <rect
          key={`${r.y},${r.x}`}
          x={r.y}
          y={r.x}
          width={1}
          height={r.w}
          fill={colorAt(stops, r.y / (WORDMARK_W - 1))}
        />
      ))}
    </svg>
  );
}
