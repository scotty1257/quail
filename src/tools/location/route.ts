import { z } from 'zod';
import { fromSite } from '../../autonomy/label';
import { buildMapDisplay, MAP_MAX_STEPS, type MapStep } from '../../interaction/map';
import { defineTool, traitsFor } from '../registry';
import { routeProfile } from './elevation';
import { type Place, resolvePlace, sourceNote } from './geocode';
import { getJson } from './http';
import { fmtDistance, fmtDuration } from './units';

/** What OSRM says to do at the start of a step. */
type Maneuver = { type: string; modifier?: string };
/** One step of an OSRM route: what to do, the road it leads onto, and how far in metres it then goes. */
type OsrmStep = { distance: number; name: string; maneuver: Maneuver };

/** The OSRM route reply (the fields quail reads). */
type Osrm = {
  code: string;
  message?: string;
  routes?: {
    distance: number;
    duration: number;
    /** The whole line as an encoded polyline (asked for with `overview=full`); the map draws it. */
    geometry?: unknown;
    legs: { steps: OsrmStep[] }[];
  }[];
};

/** What to do at one OSRM step ("Turn slight left onto Main Street"), as the model reads it, without its length. */
function stepWords(s: OsrmStep): string {
  const { type, modifier } = s.maneuver;
  const road = s.name ? ` onto ${s.name}` : '';
  return type === 'depart'
    ? `Head ${modifier ?? 'out'}${s.name ? ` on ${s.name}` : ''}`
    : type === 'arrive'
      ? 'Arrive'
      : type === 'roundabout' || type === 'rotary'
        ? `Take the roundabout${road}`
        : type === 'merge' || type === 'on ramp' || type === 'off ramp' || type === 'fork'
          ? `${type[0].toUpperCase()}${type.slice(1)} ${modifier ?? ''}${road}`.replace(/\s+/g, ' ')
          : modifier
            ? `${modifier === 'straight' ? 'Continue straight' : `Turn ${modifier}`}${road}`
            : `Continue${road}`;
}

/** One OSRM step as a spoken-style direction ("Turn left onto Main Street — 200 m"). */
export function stepText(s: OsrmStep): string {
  return s.maneuver.type === 'arrive' ? stepWords(s) : `${stepWords(s)} — ${fmtDistance(s.distance)}`;
}

/** OSRM's sides, as the card's sentences say them. */
const SIDES = new Map([
  ['left', 'left'],
  ['right', 'right'],
  ['slight left', 'slightly left'],
  ['slight right', 'slightly right'],
  ['sharp left', 'sharply left'],
  ['sharp right', 'sharply right'],
]);
/** The side a manoeuvre goes to ("slightly left"), or undefined when it goes to neither. */
const sideOf = ({ modifier }: Maneuver) => SIDES.get(modifier ?? '');
/** The same without how sharply: a fork and a ramp are on one side or the other. */
const plainSideOf = (maneuver: Maneuver) => sideOf(maneuver)?.replace(/^\w+ly /, '');

/** What a manoeuvre asks for, as the start of a sentence that a road's name can end. */
function action(maneuver: Maneuver): string {
  const { type, modifier } = maneuver;
  const side = sideOf(maneuver);
  if (type === 'roundabout' || type === 'rotary') return 'Take the roundabout';
  if (type === 'exit roundabout' || type === 'exit rotary') return 'Leave the roundabout';
  if (type === 'merge') return side ? `Merge ${side}` : 'Merge';
  if (modifier === 'uturn') return 'Make a U-turn';
  if (type === 'fork') return side ? `Keep ${plainSideOf(maneuver)} at the fork` : 'Go straight at the fork';
  if (type === 'on ramp' || type === 'off ramp')
    return side ? `Take the ramp on the ${plainSideOf(maneuver)}` : 'Take the ramp';
  if (!side) return modifier === 'straight' ? 'Continue straight' : 'Continue';
  // The road bends or changes its name here, and there is no turn to look for.
  if (type === 'new name' || type === 'notification' || type === 'use lane') return `Continue ${side}`;
  if (type === 'end of road') return `Turn ${side} at the end of the road`;
  return type === 'roundabout turn' ? `Turn ${side} at the roundabout` : `Turn ${side}`;
}

/**
 * One OSRM step in a plain sentence for the card ("Turn slightly left onto Main Street"). The model's own text keeps
 * the wording it has always had (stepWords), so the two are written apart.
 */
export function cardStepText({ name, maneuver }: OsrmStep): string {
  if (maneuver.type === 'arrive') return 'Arrive';
  // Its modifier says which side of the road the start is on, not a way to head.
  if (maneuver.type === 'depart') return name ? `Start on ${name}` : 'Start';
  return name ? `${action(maneuver)} onto ${name}` : action(maneuver);
}

/**
 * The arrow for an OSRM manoeuvre: the nearest of the map's eight turns. A ramp, a fork, a road's end and a roundabout
 * small enough to be a turn go the way their modifier says, slight and sharp alike. So does a type OSRM adds later,
 * which its documentation says to treat as a turn; with no side to go to, it is straight on.
 */
export function stepTurn(maneuver: Maneuver): MapStep['turn'] {
  const { type, modifier } = maneuver;
  if (type === 'depart' || type === 'arrive' || type === 'merge') return type;
  if (type === 'roundabout' || type === 'rotary') return 'roundabout';
  if (modifier === 'uturn') return 'uturn';
  const side = plainSideOf(maneuver);
  return side === 'left' || side === 'right' ? side : 'straight';
}

/** One OSRM step as the card shows it. */
const mapStep = (s: OsrmStep): MapStep => ({
  text: cardStepText(s),
  distance: s.distance,
  turn: stepTurn(s.maneuver),
});

/**
 * The longest encoded line read. A drive across a continent is about a megabyte (300,000 vertices); twice that is
 * past any road, and a reply that long is a server gone wrong, whose line is left off the map.
 */
const POLYLINE_MAX_CHARS = 2_000_000;

/**
 * The [lat, lon] pairs of an encoded polyline at five decimal places, the format OSRM sends a route's line in: each
 * number is a signed difference from the one before, in 5-bit groups offset by 63. Anything that is not a whole
 * polyline (not text, a character outside the alphabet, a number or a pair cut short) gives no vertices at all: a
 * line drawn from half-read numbers would cross the map somewhere the route never went. Neither does a line longer
 * than POLYLINE_MAX_CHARS, which no route is.
 */
export function decodePolyline(encoded: unknown): [number, number][] {
  if (typeof encoded !== 'string' || encoded.length > POLYLINE_MAX_CHARS) return [];
  const out: [number, number][] = [];
  let at = 0;
  let lat = 0;
  let lon = 0;
  const next = (): number | undefined => {
    let value = 0;
    for (let shift = 0; at < encoded.length && shift <= 30; shift += 5) {
      const group = encoded.charCodeAt(at++) - 63;
      if (group < 0 || group > 63) return undefined;
      value |= (group & 31) << shift;
      if (group < 32) return value & 1 ? ~(value >> 1) : value >> 1;
    }
    return undefined;
  };
  while (at < encoded.length) {
    const dLat = next();
    const dLon = dLat === undefined ? undefined : next();
    if (dLat === undefined || dLon === undefined) return [];
    lat += dLat;
    lon += dLon;
    out.push([lat / 1e5, lon / 1e5]);
  }
  return out;
}

/** How the owner gets there, as the routing server names its profiles. */
export type TravelBy = 'car' | 'bike' | 'foot';

/**
 * Asks the public OSRM server of openstreetmap.de for a way between two points. `line` adds the route's line for the
 * map: overview=full, and geometries=polyline names the format decodePolyline reads (the server's default, said
 * aloud). Only the two coordinates go to the server.
 */
function askRoute(a: Place, b: Place, by: TravelBy, o: { line: boolean; steps: boolean }, signal: AbortSignal) {
  const overview = o.line ? 'overview=full&geometries=polyline' : 'overview=false';
  const url = `https://routing.openstreetmap.de/routed-${by}/route/v1/driving/${a.lon},${a.lat};${b.lon},${b.lat}?${overview}&steps=${o.steps}`;
  return getJson<Osrm>(url, signal);
}

/**
 * How many seconds the way from one point to another takes at the map's normal speeds, without traffic; undefined when
 * the server finds no way. What `route` asks, without the line and the steps: when to leave needs only the time.
 */
export async function travelSeconds(
  from: Place,
  to: Place,
  by: TravelBy,
  signal: AbortSignal,
): Promise<number | undefined> {
  const j = await askRoute(from, to, by, { line: false, steps: false }, signal);
  const route = j.routes?.[0];
  return j.code === 'Ok' && route ? route.duration : undefined;
}

/** `route`: distance, time and directions between two places. */
export const routeTool = defineTool({
  name: 'route',
  description:
    'Distance, travel time and turn-by-turn directions between two places by car, bike or on foot (OpenStreetMap routing). "from" defaults to the user\'s location. Times assume normal speeds: no live traffic and no public transit.',
  schema: z.object({
    to: z.string().describe('Destination place or address'),
    from: z.string().optional().describe("Start; leave out for the user's location"),
    mode: z.enum(['car', 'bike', 'foot']).optional().describe('Default car'),
    steps: z.boolean().optional().describe('Include turn-by-turn directions (default true)'),
  }),
  risk: 'network',
  traits: traitsFor({ readsOnly: () => true }),
  brings: () => fromSite('openstreetmap.org'),
  label: (a) => `${a.from || 'here'} → ${a.to}${a.mode && a.mode !== 'car' ? ` (${a.mode})` : ''}`,
  async run({ to, from, mode = 'car', steps = true }, ctx) {
    const [a, b] = await Promise.all([
      resolvePlace(ctx.config, from, ctx.signal),
      resolvePlace(ctx.config, to, ctx.signal),
    ]);
    const j = await askRoute(a, b, mode, { line: true, steps }, ctx.signal);
    const route = j.routes?.[0];
    if (j.code !== 'Ok' || !route)
      return {
        output: `No ${mode} route found from ${a.label} to ${b.label}${j.message ? `: ${j.message}` : ''}.`,
        isError: true,
        summary: 'no route',
      };
    const lines = [
      `From: ${a.label}${sourceNote(a)}`,
      `To: ${b.label}`,
      `By ${mode}: ${fmtDistance(route.distance)}, about ${fmtDuration(route.duration)} (no live traffic)`,
    ];
    const all = steps
      ? route.legs.flatMap((l) => l.steps).filter((s) => s.distance > 0 || s.maneuver.type === 'arrive')
      : [];
    const listed = all.slice(0, MAP_MAX_STEPS);
    if (steps) {
      lines.push('Directions:', ...listed.map((s, i) => `${i + 1}. ${stepText(s)}`));
      if (all.length > listed.length) lines.push(`… ${all.length - listed.length} more steps`);
    }
    const line = decodePolyline(route.geometry);
    // A driver does not feel the hills; a rider or a walker plans by them.
    const climb = mode === 'car' ? undefined : await routeProfile(line, ctx.signal);
    return {
      output: lines.join('\n'),
      summary: `${fmtDistance(route.distance)} · ${fmtDuration(route.duration)} by ${mode}`,
      map: buildMapDisplay({
        points: [a, b],
        route: line,
        travel: mode,
        distance: route.distance,
        duration: route.duration,
        steps: listed.map(mapStep),
        ...climb,
      }),
    };
  },
});
