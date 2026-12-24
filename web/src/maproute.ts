/**
 * What the page says about a route under its map, worked out from the map alone (views/RouteExtras.tsx draws it): the
 * climb as a line to draw and as words, and the steps as rows.
 */
import { heightText, type MapDisplay, type MapStep } from '../../src/interaction/map';
import { formatDistance } from './map';

/** The plot's own units, stretched to the width it is given. Its line keeps clear of the top and bottom edges. */
export const PLOT = { width: 100, height: 56 };
const PLOT_INSET = 2;
const PLOT_BASE = 4;

/**
 * The least height the plot's scale covers, in metres. The scale otherwise fits the route, and a riverside path with
 * three metres of error in it would be drawn as a mountain range.
 */
export const FLAT_SPAN = 20;

/** A route's climb ready to draw. */
export interface ClimbView {
  /** The profile's line, and the area from it down to the plot's foot, as SVG paths in PLOT's units. */
  line: string;
  area: string;
  /** What the scale's two ends say, and the length at the far end of the line. */
  top: string;
  bottom: string;
  length: string;
  climb?: string;
  descent?: string;
  /** The whole of it in a sentence or two, for a reader who cannot see the drawing. */
  words: string;
}

/** A height with its unit in full, since a screen reader may say "m" as a letter. */
const spoken = (metres: number, feet: boolean) => {
  const [number] = heightText(metres, feet).split(' ');
  return `${number} ${feet ? (number === '1' ? 'foot' : 'feet') : number === '1' ? 'metre' : 'metres'}`;
};

const hundredth = (v: number) => Math.round(v * 100) / 100;

/** The profile's line across the plot, on a scale from `low` up through `span` metres. */
function profileLine(profile: number[], low: number, span: number): string {
  const room = PLOT.height - PLOT_INSET - PLOT_BASE;
  return profile
    .map((height, i) => {
      const x = hundredth((i / (profile.length - 1)) * PLOT.width);
      const y = hundredth(PLOT.height - PLOT_INSET - ((height - low) / span) * room);
      return `${i === 0 ? 'M' : 'L'}${x} ${y}`;
    })
    .join('');
}

/** The climb of a bike or foot route, or undefined for a map without a profile. */
export function climbView(map: MapDisplay, miles: boolean): ClimbView | undefined {
  const { profile, climb, descent } = map;
  if (!profile) return undefined;
  const [low, high] = [Math.min(...profile), Math.max(...profile)];
  const span = Math.max(high - low, FLAT_SPAN);
  const line = profileLine(profile, low, span);
  const known = climb !== undefined && descent !== undefined;
  const ends = `The lowest point is at ${spoken(low, miles)} and the highest at ${spoken(high, miles)}.`;
  return {
    line,
    area: `${line}L${PLOT.width} ${PLOT.height}L0 ${PLOT.height}Z`,
    top: heightText(low + span, miles),
    bottom: heightText(low, miles),
    length: map.distance === undefined ? 'End' : formatDistance(map.distance, miles),
    ...(known ? { climb: heightText(climb, miles), descent: heightText(descent, miles) } : {}),
    words: known ? `Climbs ${spoken(climb, miles)} and drops ${spoken(descent, miles)}. ${ends}` : ends,
  };
}

/** One step's row. `distance` is how far it goes, left out for arriving. */
export interface StepRow {
  text: string;
  turn: MapStep['turn'];
  distance?: string;
}

/** A route's steps ready to list. */
export interface StepsView {
  /** What the button calls them: "11 steps", or "the first 25 steps". */
  name: string;
  rows: StepRow[];
  /** What to do for the rest, when the list stops before the route does. */
  rest?: string;
}

/**
 * What the end of a list cut short says. The map does not carry how many steps were left out, but the route's length
 * less that of the steps listed is how far they go.
 */
function restText(map: MapDisplay, steps: MapStep[], miles: boolean): string {
  const left = (map.distance ?? 0) - steps.reduce((sum, step) => sum + step.distance, 0);
  return left >= 1
    ? `The last ${formatDistance(left, miles)} are not listed here. Open the route in Maps for the rest.`
    : 'The rest of the way is not listed here. Open the route in Maps for it.';
}

/** The steps of a route, or undefined for a map that lists none. A list that does not end by arriving was cut short. */
export function stepsView(map: MapDisplay, miles: boolean): StepsView | undefined {
  const { steps } = map;
  if (!steps?.length) return undefined;
  const count = `${steps.length} ${steps.length === 1 ? 'step' : 'steps'}`;
  const whole = steps[steps.length - 1].turn === 'arrive';
  return {
    name: whole ? count : `the first ${count}`,
    rows: steps.map(({ text, turn, distance }) => ({
      text,
      turn,
      ...(distance > 0 ? { distance: formatDistance(distance, miles) } : {}),
    })),
    ...(whole ? {} : { rest: restText(map, steps, miles) }),
  };
}
