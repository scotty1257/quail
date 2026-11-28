import { z } from 'zod';
import type { Config } from '../config';
import { USER_AGENT } from '../util/http';
import { defineTool } from './registry';

/**
 * Location tools: where the user is, what's nearby, how to get somewhere, and the weather there. All keyless:
 * OpenStreetMap (Nominatim geocoding, Overpass places, OSRM routing), Open-Meteo (weather, timezones) and, when no
 * location is configured, an approximate IP lookup (ipwho.is).
 */

const UA = USER_AGENT;
const TIMEOUT = 20000;

export interface Place {
  lat: number;
  lon: number;
  label: string;
  /** How we know: the config, an IP lookup (approximate) or a geocoded name. */
  source: 'config' | 'ip' | 'geocoded';
}

async function getJson<T>(url: string, signal: AbortSignal, init: RequestInit = {}): Promise<T> {
  const r = await fetch(url, {
    ...init,
    headers: { 'User-Agent': UA, Accept: 'application/json', ...(init.headers ?? {}) },
    signal: AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT)]),
  });
  if (!r.ok) throw new Error(`${new URL(url).host}: HTTP ${r.status}`);
  return (await r.json()) as T;
}

// ── units ───────────────────────────────────────────────────────────────────

/** US-style units when the system locale's region uses them. */
export function imperial(locale = Intl.NumberFormat().resolvedOptions().locale): boolean {
  return /-(US|LR|MM)\b/i.test(locale);
}

export function fmtDistance(meters: number, imp = imperial()): string {
  if (imp) {
    const mi = meters / 1609.344;
    return mi < 0.1 ? `${Math.round(meters * 3.281)} ft` : `${mi < 10 ? mi.toFixed(1) : Math.round(mi)} mi`;
  }
  return meters < 1000 ? `${Math.round(meters)} m` : `${(meters / 1000).toFixed(meters < 10000 ? 1 : 0)} km`;
}

export function fmtDuration(sec: number): string {
  const m = Math.round(sec / 60);
  if (m < 60) return `${Math.max(1, m)} min`;
  return `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')} min`;
}

/** Great-circle distance in meters. */
export function haversine(a: { lat: number; lon: number }, b: { lat: number; lon: number }): number {
  const R = 6371000;
  const rad = (d: number) => (d * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat);
  const dLon = rad(b.lon - a.lon);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

// ── where things are ────────────────────────────────────────────────────────

type Nominatim = {
  lat: string;
  lon: string;
  display_name: string;
  type?: string;
  class?: string;
  address?: Record<string, string>;
};

export async function geocode(query: string, signal: AbortSignal, near?: Place): Promise<Place & { kind?: string }> {
  const params = new URLSearchParams({ q: query, format: 'jsonv2', limit: '1', addressdetails: '1' });
  // Prefer matches around the user ("Main Street" means the nearby one), without excluding the rest of the world.
  if (near) params.set('viewbox', `${near.lon - 0.5},${near.lat + 0.5},${near.lon + 0.5},${near.lat - 0.5}`);
  const hits = await getJson<Nominatim[]>(`https://nominatim.openstreetmap.org/search?${params}`, signal);
  if (!hits.length) throw new Error(`Couldn't find "${query}" on the map. Try adding the city or country.`);
  const h = hits[0];
  return {
    lat: +h.lat,
    lon: +h.lon,
    label: h.display_name,
    source: 'geocoded',
    kind: h.type && h.type !== 'yes' ? h.type : h.class,
  };
}

let cached: { at: number; key: string; place: Place } | undefined;

/** The user's location: the configured one, else an approximate IP lookup. Cached for 10 minutes. */
export async function currentPlace(c: Config, signal: AbortSignal): Promise<Place> {
  const key = c.location ?? '';
  if (cached && cached.key === key && Date.now() - cached.at < 600_000) return cached.place;
  let place: Place;
  if (key.trim()) place = { ...(await geocode(key, signal)), label: key.trim(), source: 'config' };
  else {
    const j = await getJson<{
      success: boolean;
      message?: string;
      latitude: number;
      longitude: number;
      city?: string;
      region?: string;
      country?: string;
    }>('https://ipwho.is/', signal);
    if (!j.success)
      throw new Error(
        `IP location lookup failed: ${j.message ?? 'unknown error'}. Set location = "City, Country" in the quail config.`,
      );
    place = {
      lat: j.latitude,
      lon: j.longitude,
      label: [j.city, j.region, j.country].filter(Boolean).join(', '),
      source: 'ip',
    };
  }
  cached = { at: Date.now(), key, place };
  return place;
}

const HERE = /^\s*(here|me|my location|current location|near me|nearby|where i am)?\s*$/i;

/** A place the model named, or the user's location when it named none ("here"). */
async function resolve(c: Config, query: string | undefined, signal: AbortSignal): Promise<Place> {
  if (!query || HERE.test(query)) return currentPlace(c, signal);
  const near = await currentPlace(c, signal).catch(() => undefined);
  return geocode(query, signal, near);
}

const sourceNote = (p: Place) =>
  p.source === 'ip'
    ? ' (approximate, from the IP address — the user can set location = "…" in the quail config for accuracy)'
    : p.source === 'config'
      ? ' (from the quail config)'
      : '';

// ── weather & time ──────────────────────────────────────────────────────────

const WMO: Record<number, string> = {
  0: 'clear',
  1: 'mostly clear',
  2: 'partly cloudy',
  3: 'overcast',
  45: 'fog',
  48: 'freezing fog',
  51: 'light drizzle',
  53: 'drizzle',
  55: 'heavy drizzle',
  56: 'freezing drizzle',
  57: 'freezing drizzle',
  61: 'light rain',
  63: 'rain',
  65: 'heavy rain',
  66: 'freezing rain',
  67: 'freezing rain',
  71: 'light snow',
  73: 'snow',
  75: 'heavy snow',
  77: 'snow grains',
  80: 'light showers',
  81: 'showers',
  82: 'violent showers',
  85: 'snow showers',
  86: 'heavy snow showers',
  95: 'thunderstorm',
  96: 'thunderstorm with hail',
  99: 'thunderstorm with heavy hail',
};
export const weatherText = (code: number) => WMO[code] ?? `code ${code}`;

type Meteo = {
  timezone: string;
  utc_offset_seconds: number;
  current?: {
    time: string;
    temperature_2m: number;
    apparent_temperature: number;
    weather_code: number;
    wind_speed_10m: number;
    precipitation: number;
    relative_humidity_2m: number;
  };
  daily?: {
    time: string[];
    weather_code: number[];
    temperature_2m_max: number[];
    temperature_2m_min: number[];
    precipitation_probability_max: number[];
    sunrise: string[];
    sunset: string[];
  };
};

async function meteo(p: Place, days: number, signal: AbortSignal): Promise<Meteo> {
  const imp = imperial();
  const params = new URLSearchParams({
    latitude: String(p.lat),
    longitude: String(p.lon),
    timezone: 'auto',
    forecast_days: String(days),
    current: 'temperature_2m,apparent_temperature,weather_code,wind_speed_10m,precipitation,relative_humidity_2m',
    daily: 'weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max,sunrise,sunset',
    ...(imp ? { temperature_unit: 'fahrenheit', wind_speed_unit: 'mph', precipitation_unit: 'inch' } : {}),
  });
  return getJson<Meteo>(`https://api.open-meteo.com/v1/forecast?${params}`, signal);
}

/** "Thursday 2:41 PM" at a UTC offset, independent of this machine's timezone. */
export function localTime(offsetSec: number, now = Date.now()): string {
  const d = new Date(now + offsetSec * 1000);
  return d.toLocaleString(undefined, { timeZone: 'UTC', weekday: 'long', hour: 'numeric', minute: '2-digit' });
}

const hhmm = (iso: string) => iso.slice(11, 16);

// ── tools ───────────────────────────────────────────────────────────────────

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
    const p = await resolve(ctx.config, place, ctx.signal);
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

export const weatherTool = defineTool({
  name: 'weather',
  description:
    "Current weather and a daily forecast (up to 7 days) for the user's location or a named place: conditions, temperatures, chance of rain, sunrise and sunset.",
  schema: z.object({
    place: z.string().optional().describe("Leave out for the user's location"),
    days: z.number().int().min(1).max(7).optional().describe('Days of forecast (default 3)'),
  }),
  risk: 'network',
  label: (a) => `${a.place || 'here'}${a.days ? ` · ${a.days} days` : ''}`,
  async run({ place, days = 3 }, ctx) {
    const p = await resolve(ctx.config, place, ctx.signal);
    const m = await meteo(p, days, ctx.signal);
    const imp = imperial();
    const deg = imp ? '°F' : '°C';
    const lines = [`Weather for ${p.label}${sourceNote(p)} — local time ${localTime(m.utc_offset_seconds)}`];
    const c = m.current;
    if (c)
      lines.push(
        `Now: ${weatherText(c.weather_code)}, ${Math.round(c.temperature_2m)}${deg} (feels ${Math.round(c.apparent_temperature)}${deg}), humidity ${c.relative_humidity_2m}%, wind ${Math.round(c.wind_speed_10m)} ${imp ? 'mph' : 'km/h'}${c.precipitation ? `, precipitation ${c.precipitation} ${imp ? 'in' : 'mm'}` : ''}`,
      );
    const d = m.daily;
    if (d)
      for (let i = 0; i < d.time.length; i++) {
        const day = new Date(`${d.time[i]}T12:00:00Z`).toLocaleDateString(undefined, {
          timeZone: 'UTC',
          weekday: 'short',
          month: 'short',
          day: 'numeric',
        });
        lines.push(
          `${day}: ${weatherText(d.weather_code[i])}, ${Math.round(d.temperature_2m_min[i])}–${Math.round(d.temperature_2m_max[i])}${deg}, rain chance ${d.precipitation_probability_max[i] ?? 0}%, sunrise ${hhmm(d.sunrise[i])}, sunset ${hhmm(d.sunset[i])}`,
        );
      }
    return {
      output: lines.join('\n'),
      summary: c ? `${weatherText(c.weather_code)}, ${Math.round(c.temperature_2m)}${deg}` : `${days}-day forecast`,
    };
  },
});

// ── nearby places ───────────────────────────────────────────────────────────

/** Everyday words → OpenStreetMap tags. Anything else is searched by name. */
const CATEGORIES: [RegExp, string][] = [
  [/\b(coffee|cafe|café|coffee shop)s?\b/, 'amenity=cafe'],
  [/\b(restaurant|food|dinner|lunch|eat|eats|place to eat)s?\b/, 'amenity=restaurant'],
  [/\b(fast food|burger|takeaway|take-out|takeout)s?\b/, 'amenity=fast_food'],
  [/\b(bar|cocktail)s?\b/, 'amenity=bar'],
  [/\b(pub|brewery|breweries)s?\b/, 'amenity=pub'],
  [/\b(pharmacy|pharmacies|drugstore|chemist)s?\b/, 'amenity=pharmacy'],
  [/\b(hospital|emergency room|er)s?\b/, 'amenity=hospital'],
  [/\b(clinic|urgent care|doctor)s?\b/, 'amenity=clinic'],
  [/\b(dentist)s?\b/, 'amenity=dentist'],
  [/\b(atm|cash machine)s?\b/, 'amenity=atm'],
  [/\b(bank)s?\b/, 'amenity=bank'],
  [/\b(gas station|petrol|fuel|gas)s?\b/, 'amenity=fuel'],
  [/\b(ev charg\w*|charging station|charger)s?\b/, 'amenity=charging_station'],
  [/\b(parking|car park|garage)s?\b/, 'amenity=parking'],
  [/\b(toilet|restroom|bathroom)s?\b/, 'amenity=toilets'],
  [/\b(library|libraries)\b/, 'amenity=library'],
  [/\b(post office)s?\b/, 'amenity=post_office'],
  [/\b(police)\b/, 'amenity=police'],
  [/\b(cinema|movie theater|movies)s?\b/, 'amenity=cinema'],
  [/\b(school)s?\b/, 'amenity=school'],
  [/\b(supermarket|grocery|groceries|grocery store)s?\b/, 'shop=supermarket'],
  [/\b(convenience store|corner shop|bodega)s?\b/, 'shop=convenience'],
  [/\b(bakery|bakeries)\b/, 'shop=bakery'],
  [/\b(hardware store)s?\b/, 'shop=hardware'],
  [/\b(bike shop|bicycle shop)s?\b/, 'shop=bicycle'],
  [/\b(hotel|motel)s?\b/, 'tourism=hotel'],
  [/\b(museum)s?\b/, 'tourism=museum'],
  [/\b(attraction|sight|things to do|tourist)s?\b/, 'tourism=attraction'],
  [/\b(viewpoint|lookout|view)s?\b/, 'tourism=viewpoint'],
  [/\b(campsite|camping|campground)s?\b/, 'tourism=camp_site'],
  [/\b(park|playground)s?\b/, 'leisure=park'],
  [/\b(gym|fitness)s?\b/, 'leisure=fitness_centre'],
  [/\b(trailhead|hiking|hike|trail)s?\b/, 'highway=trailhead'],
  [/\b(bus stop|bus)s?\b/, 'highway=bus_stop'],
  [/\b(train station|railway station|station|subway|metro)s?\b/, 'railway=station'],
];

const CUISINES = [
  'thai',
  'italian',
  'pizza',
  'sushi',
  'japanese',
  'chinese',
  'indian',
  'mexican',
  'vietnamese',
  'korean',
  'french',
  'greek',
  'burger',
  'vegan',
  'vegetarian',
  'ramen',
  'seafood',
  'steak',
  'bbq',
  'mediterranean',
  'middle eastern',
  'turkish',
  'spanish',
  'american',
  'breakfast',
  'brunch',
];

/** What to ask Overpass for: an OSM tag (plus a cuisine) or a name match. */
export function placeFilter(what: string): { tag?: [string, string]; cuisine?: string; name?: string } {
  const w = what.toLowerCase().trim();
  const cuisine = CUISINES.find((c) => new RegExp(`\\b${c}\\b`).test(w));
  for (const [re, tag] of CATEGORIES) {
    if (re.test(w)) {
      const [k, v] = tag.split('=');
      return { tag: [k, v], cuisine };
    }
  }
  // "thai" alone means Thai restaurants.
  if (cuisine) return { tag: ['amenity', 'restaurant'], cuisine };
  return { name: what.trim() };
}

const quote = (s: string) => s.replace(/[\\"]/g, '\\$&');
const reEscape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

type OsmEl = {
  type: string;
  id: number;
  lat?: number;
  lon?: number;
  center?: { lat: number; lon: number };
  tags?: Record<string, string>;
};

function address(t: Record<string, string>): string {
  const street = [t['addr:housenumber'], t['addr:street']].filter(Boolean).join(' ');
  return [street, t['addr:city']].filter(Boolean).join(', ');
}

type Hit = { tags: Record<string, string>; pos: { lat: number; lon: number }; dist: number };

/** A search box around a point, as Nominatim's viewbox (lon1,lat1,lon2,lat2). */
export function viewbox(c: { lat: number; lon: number }, meters: number): string {
  const dLat = meters / 111320;
  const dLon = meters / (111320 * Math.max(0.1, Math.cos((c.lat * Math.PI) / 180)));
  return `${c.lon - dLon},${c.lat + dLat},${c.lon + dLon},${c.lat - dLat}`;
}

async function nominatimNearby(what: string, center: Place, r: number, signal: AbortSignal): Promise<Hit[]> {
  // "coffee" finds nothing as free text; the structured amenity search for "cafe" finds every café.
  const f = placeFilter(what);
  const term: Record<string, string> = f.tag
    ? { amenity: [f.cuisine, f.tag[1].replace(/_/g, ' ')].filter(Boolean).join(' ') }
    : { q: what };
  const params = new URLSearchParams({
    ...term,
    format: 'jsonv2',
    limit: '40',
    bounded: '1',
    viewbox: viewbox(center, r),
    extratags: '1',
    addressdetails: '1',
  });
  const rows = await getJson<
    (Nominatim & { name?: string; category?: string; extratags?: Record<string, string> | null })[]
  >(`https://nominatim.openstreetmap.org/search?${params}`, signal);
  return rows.map((h) => {
    const a = h.address ?? {};
    const tags: Record<string, string> = {
      ...(h.extratags ?? {}),
      ...(h.name ? { name: h.name } : {}),
      ...(h.category && h.type ? { [h.category]: h.type } : {}),
      ...(a.road ? { 'addr:street': a.road } : {}),
      ...(a.house_number ? { 'addr:housenumber': a.house_number } : {}),
      ...((a.city ?? a.town ?? a.village) ? { 'addr:city': a.city ?? a.town ?? a.village } : {}),
    };
    const pos = { lat: +h.lat, lon: +h.lon };
    return { tags, pos, dist: haversine(center, pos) };
  });
}

async function overpassNearby(what: string, center: Place, r: number, signal: AbortSignal): Promise<Hit[]> {
  const f = placeFilter(what);
  const sel = f.tag
    ? `["${quote(f.tag[0])}"="${quote(f.tag[1])}"]${f.cuisine ? `["cuisine"~"${quote(f.cuisine)}",i]` : ''}`
    : `["name"~"${quote(reEscape(f.name!))}",i]`;
  const query = `[out:json][timeout:20];nwr${sel}(around:${r},${center.lat},${center.lon});out center tags 200;`;
  const j = await getJson<{ elements: OsmEl[] }>('https://overpass-api.de/api/interpreter', signal, {
    method: 'POST',
    body: new URLSearchParams({ data: query }),
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  });
  const unnamedOk = new Set(['toilets', 'parking', 'atm', 'charging_station', 'bus_stop', 'trailhead']);
  return j.elements.flatMap((e) => {
    const pos = e.lat !== undefined ? { lat: e.lat, lon: e.lon! } : e.center;
    if (!pos || !e.tags || !(e.tags.name || e.tags.brand || unnamedOk.has(f.tag?.[1] ?? ''))) return [];
    return [{ tags: e.tags, pos, dist: haversine(center, pos) }];
  });
}

export const placesTool = defineTool({
  name: 'places',
  description:
    'Find places near the user or near a named place, from OpenStreetMap: e.g. "coffee", "pharmacy", "thai restaurant", "ev charging", "parks", "hotel", or a business name. Returns the closest matches with distance, address, opening hours and website. No ratings or live open/closed status.',
  schema: z.object({
    what: z.string().describe('What to look for: a kind of place or a name'),
    near: z.string().optional().describe("A place or address to search around; leave out for the user's location"),
    radius_km: z
      .number()
      .min(0.1)
      .max(50)
      .optional()
      .describe('Search radius in km (default: 2, widening to 8 and 25 when nothing is found)'),
    limit: z.number().int().min(1).max(20).optional().describe('Max results (default 8)'),
  }),
  risk: 'network',
  label: (a) => `${a.what}${a.near ? ` near ${a.near}` : ''}`,
  async run({ what, near, radius_km, limit = 8 }, ctx) {
    const center = await resolve(ctx.config, near, ctx.signal);
    // Nominatim answers in well under a second and understands "pharmacy" or "thai restaurant"; Overpass is
    // exhaustive but the public servers are often overloaded, so it is only the fallback. With no radius given,
    // widen the search until something turns up (2 → 8 → 25 km): the nearest café may be a town away.
    const radii = radius_km ? [radius_km] : [2, 8, 25];
    let r = 0;
    let hits: Hit[] = [];
    for (const km of radii) {
      r = Math.round(km * 1000);
      hits = (await nominatimNearby(what, center, r, ctx.signal).catch(() => [] as Hit[])).filter(
        (x) => x.dist <= r * 1.05,
      );
      if (hits.length) break;
    }
    let unavailable = '';
    if (!hits.length) {
      try {
        hits = await overpassNearby(what, center, r, AbortSignal.any([ctx.signal, AbortSignal.timeout(10000)]));
      } catch (e) {
        if (ctx.signal.aborted) throw e;
        unavailable =
          ' (the exhaustive OpenStreetMap search, Overpass, is not responding right now, so only the quick search ran)';
      }
    }
    const found = hits
      .filter((x) => x.dist <= r * 1.05)
      .sort((a, b) => a.dist - b.dist)
      .slice(0, limit);
    const where = `${center.label}${sourceNote(center)}`;
    if (!found.length)
      return {
        output: `No "${what}" found within ${fmtDistance(r)} of ${where}${unavailable}. Try a different word (OpenStreetMap may also simply be missing it).`,
        summary: 'none found',
      };
    const lines = found.map((x, i) => {
      const t = x.tags;
      const kind =
        (t.cuisine ? `${t.cuisine.replace(/;/g, ', ').replace(/_/g, ' ')} ` : '') +
        (t.amenity ?? t.shop ?? t.tourism ?? t.leisure ?? t.railway ?? t.highway ?? '').replace(/_/g, ' ');
      const bits = [
        `${i + 1}. ${t.name ?? t.brand ?? `(unnamed ${kind.trim()})`} — ${fmtDistance(x.dist)}${kind.trim() ? ` · ${kind.trim()}` : ''}`,
        address(t) && `   address: ${address(t)}`,
        t.opening_hours && `   hours: ${t.opening_hours}`,
        (t.website ?? t['contact:website']) && `   website: ${t.website ?? t['contact:website']}`,
        (t.phone ?? t['contact:phone']) && `   phone: ${t.phone ?? t['contact:phone']}`,
        `   map: https://www.openstreetmap.org/?mlat=${x.pos.lat.toFixed(5)}&mlon=${x.pos.lon.toFixed(5)}#map=18/${x.pos.lat.toFixed(5)}/${x.pos.lon.toFixed(5)}`,
      ];
      return bits.filter(Boolean).join('\n');
    });
    return {
      output: `"${what}" within ${fmtDistance(r)} of ${where} (closest first, straight-line distance):\n${lines.join('\n')}`,
      summary: `${found.length} found`,
    };
  },
});

// ── routes ──────────────────────────────────────────────────────────────────

type Osrm = {
  code: string;
  message?: string;
  routes?: {
    distance: number;
    duration: number;
    legs: { steps: { distance: number; name: string; maneuver: { type: string; modifier?: string } }[] }[];
  }[];
};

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
    const [a, b] = await Promise.all([resolve(ctx.config, from, ctx.signal), resolve(ctx.config, to, ctx.signal)]);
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

export const locationTools = [locationTool, placesTool, routeTool, weatherTool];
