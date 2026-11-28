import { z } from 'zod';
import { defineTool } from '../registry';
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
  label: (a) => `${a.from || 'here'} → ${a.to}${a.mode && a.mode !== 'car' ? ` (${a.mode})` : ''}`,
  async run({ to, from, mode = 'car', steps = true }, ctx) {
    const [a, b] = await Promise.all([
      resolvePlace(ctx.config, from, ctx.signal),
      resolvePlace(ctx.config, to, ctx.signal),
    ]);
    const url = `https://routing.openstreetmap.de/routed-${mode}/route/v1/driving/${a.lon},${a.lat};${b.lon},${b.lat}?overview=false&steps=${steps}`;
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
    };
  },
});
