import { z } from 'zod';
import { buildMapDisplay } from '../../interaction/map';
import { defineTool, traitsFor } from '../registry';
import { resolvePlace, sourceNote } from './geocode';
import { getJson } from './http';
import { fmtDistance, fmtDuration } from './units';

/** The OSRM route reply (the fields quail reads). */
type Osrm = {
  code: string;
  message?: string;
  routes?: {
    distance: number;
    duration: number;
    /** The whole line as an encoded polyline (asked for with `overview=full`); the map draws it. */
    geometry?: unknown;
    legs: { steps: { distance: number; name: string; maneuver: { type: string; modifier?: string } }[] }[];
  }[];
};

/** One OSRM step as a spoken-style direction ("Turn left onto Main Street — 200 m"). */
export function stepText(s: { distance: number; name: string; maneuver: { type: string; modifier?: string } }): string {
  const { type, modifier } = s.maneuver;
  const road = s.name ? ` onto ${s.name}` : '';
  const verb =
    type === 'depart'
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
  return type === 'arrive' ? verb : `${verb} — ${fmtDistance(s.distance)}`;
}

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
  traits: traitsFor({}),
  label: (a) => `${a.from || 'here'} → ${a.to}${a.mode && a.mode !== 'car' ? ` (${a.mode})` : ''}`,
  async run({ to, from, mode = 'car', steps = true }, ctx) {
    const [a, b] = await Promise.all([
      resolvePlace(ctx.config, from, ctx.signal),
      resolvePlace(ctx.config, to, ctx.signal),
    ]);
    // overview=full adds the route's line to the reply for the map, and geometries=polyline names the format
    // decodePolyline reads (the server's default, said aloud). The text below is built from the same fields as
    // before, and the request goes to the same server with the same two coordinates.
    const url = `https://routing.openstreetmap.de/routed-${mode}/route/v1/driving/${a.lon},${a.lat};${b.lon},${b.lat}?overview=full&geometries=polyline&steps=${steps}`;
    const j = await getJson<Osrm>(url, ctx.signal);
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
    if (steps) {
      const all = route.legs.flatMap((l) => l.steps).filter((s) => s.distance > 0 || s.maneuver.type === 'arrive');
      const max = 25;
      lines.push('Directions:', ...all.slice(0, max).map((s, i) => `${i + 1}. ${stepText(s)}`));
      if (all.length > max) lines.push(`… ${all.length - max} more steps`);
    }
    return {
      output: lines.join('\n'),
      summary: `${fmtDistance(route.distance)} · ${fmtDuration(route.duration)} by ${mode}`,
      map: buildMapDisplay({
        points: [a, b],
        route: decodePolyline(route.geometry),
        travel: mode,
        distance: route.distance,
        duration: route.duration,
      }),
    };
  },
});
