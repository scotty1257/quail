import { z } from 'zod';
import { currentPlace, HERE, resolvePlace, sourceNote } from './location/geocode';
import { placesTool } from './location/places';
import { routeTool } from './location/route';
import { fmtDistance, haversine } from './location/units';
import { localTime, meteo, weatherTool } from './location/weather';
import { defineTool } from './registry';

/**
 * Location tools: where the user is, what's nearby, how to get somewhere, and the weather there. All keyless:
 * OpenStreetMap (Nominatim geocoding, Overpass places, OSRM routing), Open-Meteo (weather, timezones) and, when no
 * location is configured, an approximate IP lookup (ipwho.is). Each lives in src/tools/location/; this module defines
 * `location` itself and gathers the set.
 */

/** `location`: where the user is, or where a named place is, with its timezone and local time. */
export const locationTool = defineTool({
  name: 'location',
  description:
    'Where the user is right now (no place given), or where a named place is: its address, coordinates, timezone and the local time there. Use it before answering anything that depends on where the user is.',
  schema: z.object({
    place: z.string().optional().describe("A place, address or city; leave out for the user's own location"),
  }),
  risk: 'network',
  label: (a) => a.place || 'current location',
  async run({ place }, ctx) {
    const p = await resolvePlace(ctx.config, place, ctx.signal);
    const m = await meteo(p, 1, ctx.signal).catch(() => undefined);
    const lines = [
      `${place && !HERE.test(place) ? 'Place' : 'User location'}: ${p.label}${sourceNote(p)}`,
      `Coordinates: ${p.lat.toFixed(5)}, ${p.lon.toFixed(5)}`,
      ...('kind' in p && p.kind ? [`Type: ${String(p.kind).replace(/_/g, ' ')}`] : []),
      ...(m ? [`Timezone: ${m.timezone}`, `Local time: ${localTime(m.utc_offset_seconds)}`] : []),
    ];
    if (place && !HERE.test(place)) {
      const me = await currentPlace(ctx.config, ctx.signal).catch(() => undefined);
      if (me) lines.push(`Straight-line distance from the user (${me.label}): ${fmtDistance(haversine(me, p))}`);
    }
    return { output: lines.join('\n'), summary: p.label.split(',').slice(0, 2).join(',') };
  },
});

/** The location tools in the order chat mode lists them (part of the cached prompt prefix). */
export const locationTools = [locationTool, placesTool, routeTool, weatherTool];
