import { z } from 'zod';
import { fromSite } from '../../autonomy/label';
import { buildMapDisplay } from '../../interaction/map';
import type { PlaceDetails } from '../../interaction/placedetails';
import { defineTool, traitsFor } from '../registry';
import { type Nominatim, namesPlace, type Place, resolvePlace, sourceNote } from './geocode';
import { getJson } from './http';
import { fmtDistance, haversine } from './units';

/** Everyday words → OpenStreetMap tags, without accents (plainWords). Anything else is searched by name. */
const CATEGORIES: [RegExp, string][] = [
  // Before the words they are made of: a food bank is neither a restaurant nor a bank.
  [/\bfood (bank|pantry|pantrie)s?\b/, 'social_facility=food_bank'],
  [/\bfast food\b/, 'amenity=fast_food'],
  [/\b(coffee|cafe|coffee shop)s?\b/, 'amenity=cafe'],
  [/\b(restaurant|food|dinner|lunch|eat|eats|place to eat)s?\b/, 'amenity=restaurant'],
  [/\b(burger|takeaway|take-out|takeout)s?\b/, 'amenity=fast_food'],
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
  [/\b(bus station|coach station)s?\b/, 'amenity=bus_station'],
  [/\b(fire station|fire department|fire house|firehouse)s?\b/, 'amenity=fire_station'],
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

/** Words around a category that don't make it a name: "best coffee shops near me", "24 hour pharmacy". */
const FILLER = new Set(
  (
    'a an the any some my me near nearby nearest closest around here local open now today 24 hour hours cheap best good ' +
    'great find show where is are can i get for to in at and or of place places spot spots shop shops store stores'
  ).split(' '),
);

/** A query in small letters without accents, as CATEGORIES has its words: "Café" is "cafe". */
const plainWords = (what: string) => what.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '').trim();

/** What is left of a query once its category words, cuisines and filler are taken out; '' when it was only those. */
function leftover(w: string): string {
  let rest = w;
  for (const [re] of CATEGORIES) rest = rest.replace(new RegExp(re.source, 'g'), ' ');
  for (const c of CUISINES) rest = rest.replace(new RegExp(`\\b${c}\\b`, 'g'), ' ');
  return rest
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word && !FILLER.has(word))
    .join(' ');
}

/**
 * What to ask Overpass for: an OSM tag (plus a cuisine) or a name match. A query is a category only when category
 * words are all it says; one with a word of its own left over ("Bank of America", "Museum of Modern Art") is a
 * business name and is searched whole.
 */
export function placeFilter(what: string): PlaceFilter {
  if (leftover(plainWords(what))) return { name: what.trim() };
  return categoryFilter(what) ?? { name: what.trim() };
}

type PlaceFilter = { tag?: [string, string]; cuisine?: string; name?: string };

/**
 * The category a query names, whatever else it says: "open late pharmacy" is a pharmacy. The second try when a search
 * by name finds nothing, since a word of its own may be a description ("wifi cafe") and not part of a name.
 */
export function categoryFilter(what: string): PlaceFilter | undefined {
  const w = plainWords(what);
  const cuisine = CUISINES.find((c) => new RegExp(`\\b${c}\\b`).test(w));
  for (const [re, tag] of CATEGORIES) {
    if (re.test(w)) {
      const [k, v] = tag.split('=');
      return { tag: [k, v], cuisine };
    }
  }
  // "thai" alone means Thai restaurants.
  if (cuisine) return { tag: ['amenity', 'restaurant'], cuisine };
  return undefined;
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

/** What kind of place the tags describe, in words: "thai restaurant", "cafe"; '' when they don't say. */
function kindOf(t: Record<string, string>): string {
  const cuisine = t.cuisine ? `${t.cuisine.replace(/;/g, ', ').replace(/_/g, ' ')} ` : '';
  const kind = (t.amenity ?? t.shop ?? t.tourism ?? t.leisure ?? t.railway ?? t.highway ?? '').replace(/_/g, ' ');
  return (cuisine + kind).trim();
}

/** A place's name as the list and the map show it: its name, its brand, or what kind of place it is. */
const nameOf = (t: Record<string, string>) => t.name ?? t.brand ?? `(unnamed ${kindOf(t)})`;

/**
 * The kind of place in few enough words for a line: a restaurant with its first two cuisines ("thai, vegan
 * restaurant"). A café's cuisines say "coffee shop" or list its menu, so other kinds leave them out.
 */
function shortKind(t: Record<string, string>): string {
  const eatery = t.amenity === 'restaurant' || t.amenity === 'fast_food';
  const cuisine = eatery ? t.cuisine?.split(';').slice(0, 2).join(';') : undefined;
  return kindOf({ ...t, cuisine: cuisine ?? '' });
}

/** What the list under the map shows for a place, from its tags as they are; buildMapDisplay makes them safe to show. */
const detailsOf = (t: Record<string, string>): PlaceDetails => ({
  kind: shortKind(t),
  address: address(t),
  hours: t.opening_hours,
  phone: t.phone ?? t['contact:phone'],
  website: t.website ?? t['contact:website'],
});

/**
 * The text's last line, for the model. The page lists every place under the map, so reciting them says it all twice;
 * it does not claim the user sees that list, because the terminal has none.
 */
const RECOMMEND =
  'Recommend the one or two that fit the request best and say why. Do not recite the whole list unless the user asked for one.';

/** A search box around a point, as Nominatim's viewbox (lon1,lat1,lon2,lat2). */
export function viewbox(c: { lat: number; lon: number }, meters: number): string {
  const dLat = meters / 111320;
  const dLon = meters / (111320 * Math.max(0.1, Math.cos((c.lat * Math.PI) / 180)));
  return `${c.lon - dLon},${c.lat + dLat},${c.lon + dLon},${c.lat - dLat}`;
}

async function nominatimNearby(
  what: string,
  f: PlaceFilter,
  center: Place,
  r: number,
  signal: AbortSignal,
): Promise<Hit[]> {
  // "coffee" finds nothing as free text; the structured amenity search for "cafe" finds every café.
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

async function overpassNearby(f: PlaceFilter, center: Place, r: number, signal: AbortSignal): Promise<Hit[]> {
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

/** `places`: what is near the user or a named place, closest first. */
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
  traits: traitsFor({ publicResult: (a) => namesPlace(a.near), readsOnly: () => true }),
  brings: () => fromSite('openstreetmap.org'),
  label: (a) => `${a.what}${a.near ? ` near ${a.near}` : ''}`,
  async run({ what, near, radius_km, limit = 8 }, ctx) {
    const center = await resolvePlace(ctx.config, near, ctx.signal);
    // Nominatim answers in well under a second and understands "pharmacy" or "thai restaurant"; Overpass is
    // exhaustive but the public servers are often overloaded, so it is only the fallback. With no radius given,
    // widen the search until something turns up (2 → 8 → 25 km): the nearest café may be a town away.
    const radii = radius_km ? [radius_km] : [2, 8, 25];
    const search = async (f: PlaceFilter, text: string) => {
      let r = 0;
      let hits: Hit[] = [];
      let searched = 0; // the widest radius a service has answered for
      for (const km of radii) {
        r = Math.round(km * 1000);
        const quick = await nominatimNearby(text, f, center, r, ctx.signal).catch(() => undefined);
        if (quick) searched = r;
        hits = quick?.filter((x) => x.dist <= r * 1.05) ?? [];
        if (hits.length) break;
      }
      let unavailable = '';
      if (!hits.length) {
        try {
          hits = await overpassNearby(f, center, r, AbortSignal.any([ctx.signal, AbortSignal.timeout(10000)]));
          searched = r;
        } catch (e) {
          if (ctx.signal.aborted) throw e;
          unavailable =
            ' (the exhaustive OpenStreetMap search, Overpass, is not responding right now, so only the quick search ran)';
        }
      }
      return { r: searched, hits, unavailable };
    };
    const first = placeFilter(what);
    let { r, hits, unavailable } = await search(first, what);
    // A name that finds nothing may be a description of a kind of place ("wifi cafe"): try the category it names.
    const kind = first.name && r && !hits.length ? categoryFilter(what) : undefined;
    if (kind) ({ r, hits, unavailable } = await search(kind, what));
    if (!r)
      return {
        output: [
          `The search for "${what}" could not run: neither of the OpenStreetMap search services is answering right now.`,
          'That does not mean there is none nearby. Tell the user, and try again in a few minutes.',
        ].join(' '),
        summary: 'search failed',
        isError: true,
      };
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
      const kind = kindOf(t);
      const bits = [
        `${i + 1}. ${nameOf(t)} — ${fmtDistance(x.dist)}${kind ? ` · ${kind}` : ''}`,
        address(t) && `   address: ${address(t)}`,
        t.opening_hours && `   hours: ${t.opening_hours}`,
        (t.website ?? t['contact:website']) && `   website: ${t.website ?? t['contact:website']}`,
        (t.phone ?? t['contact:phone']) && `   phone: ${t.phone ?? t['contact:phone']}`,
        `   map: https://www.openstreetmap.org/?mlat=${x.pos.lat.toFixed(5)}&mlon=${x.pos.lon.toFixed(5)}#map=18/${x.pos.lat.toFixed(5)}/${x.pos.lon.toFixed(5)}`,
      ];
      return bits.filter(Boolean).join('\n');
    });
    return {
      output: `"${what}" within ${fmtDistance(r)} of ${where} (closest first, straight-line distance):\n${lines.join('\n')}\n${RECOMMEND}`,
      summary: `${found.length} found`,
      // Numbered in the order of the text. The centre is the owner unless the model named a place to search around.
      map: buildMapDisplay({
        points: found.map((x) => ({ ...x.pos, label: nameOf(x.tags), details: detailsOf(x.tags) })),
        origin: { lat: center.lat, lon: center.lon, label: center.label, you: center.source !== 'geocoded' },
      }),
    };
  },
});
