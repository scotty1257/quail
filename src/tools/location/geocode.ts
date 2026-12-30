import type { Config } from '../../config';
import { surface } from '../../util/surface';
import { getJson } from './http';

/** A point on the map and how quail came to know it. */
export interface Place {
  lat: number;
  lon: number;
  label: string;
  /** The town the point is in with its state and country, when the geocoder names one: what a weather card shows. */
  town?: string;
  /** How we know: the config, an IP lookup (approximate) or a geocoded name. */
  source: 'config' | 'ip' | 'geocoded';
  /** The street and number, or the place's own name, when the geocoder gives one: "Kungsgatan 12". */
  street?: string;
}

/** One row of a Nominatim search reply (the fields quail reads). */
export type Nominatim = {
  lat: string;
  lon: string;
  display_name: string;
  type?: string;
  class?: string;
  /** The place's own name, for a shop or a practice. */
  name?: string;
  address?: Record<string, string>;
};

/** Nominatim found nothing for the words. Anything else that goes wrong is the network's or the server's. */
export class NotOnMap extends Error {}

/** "Kungsgatan 12" for an address with a number, else the place's name, else its road. */
function streetOf({ name, address = {} }: Nominatim): string | undefined {
  if (address.road && address.house_number) return `${address.road} ${address.house_number}`;
  return name || address.road || undefined;
}

/** The town, state and country of a Nominatim address, or undefined for a place in no town (a county, a park). */
function townOf(address: Record<string, string> = {}): string | undefined {
  const town = address.city ?? address.town ?? address.village ?? address.hamlet ?? address.municipality;
  return town && [town, address.state, address.country].filter(Boolean).join(', ');
}

/** The best Nominatim match for `query`, preferring ones around `near`. Throws when nothing matches. */
export async function geocode(query: string, signal: AbortSignal, near?: Place): Promise<Place & { kind?: string }> {
  const params = new URLSearchParams({
    q: query,
    format: 'jsonv2',
    limit: '1',
    addressdetails: '1',
    // Without it Nominatim names a place in the place's own language: Tokyo comes back as 東京都, 日本.
    'accept-language': 'en',
  });
  // Prefer matches around the user ("Main Street" means the nearby one), without excluding the rest of the world.
  if (near) params.set('viewbox', `${near.lon - 0.5},${near.lat + 0.5},${near.lon + 0.5},${near.lat - 0.5}`);
  const hits = await getJson<Nominatim[]>(`https://nominatim.openstreetmap.org/search?${params}`, signal);
  if (!hits.length) throw new NotOnMap(`Couldn't find "${query}" on the map. Try adding the city or country.`);
  const h = hits[0];
  const town = townOf(h.address);
  const street = streetOf(h);
  return {
    lat: +h.lat,
    lon: +h.lon,
    label: h.display_name,
    ...(town ? { town } : {}),
    ...(street ? { street } : {}),
    source: 'geocoded',
    kind: h.type && h.type !== 'yes' ? h.type : h.class,
  };
}

let cached: { at: number; key: string; place: Place } | undefined;

/** What the location tools answer on quail web while `location` isn't set. */
const SERVER_SIDE =
  'quail runs on a server, so it can\'t tell where the user is. Ask the user which town they mean, then name that town in the call. They can also fill in "Your location" in Settings.';

/**
 * The user's location: the configured one, else an approximate IP lookup. Cached for 10 minutes. Quail web never looks
 * its address up: that is the server's, and the town the server is in was given as the user's (#517).
 */
export async function currentPlace(c: Config, signal: AbortSignal): Promise<Place> {
  const key = c.location ?? '';
  if (!key.trim() && surface() === 'web') throw new Error(SERVER_SIDE);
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

/** Whose location a phrase means, the location itself, and the words a model puts in front of either. */
const WHOSE = "(?:my|your|the user's|user's|the user|user)";
const LOCATION = '(?:location|position|area|neighbou?rhood|city|town)';
const AROUND = '(?:near|around|close to|by|at|from) ';
const HERE = new RegExp(
  `^(?:nearby|(?:${AROUND})?(?:here|me|where i am|${WHOSE} (?:current )?${LOCATION}|(?:the )?current ${LOCATION}))?$`,
  'i',
);

/** Whether a place the model wrote means the user's own location: nothing, "here", "my current location", "around me". */
export function isHere(place: string): boolean {
  return HERE.test(place.replace(/’/g, "'").replace(/\s+/g, ' ').trim().replace(/\.$/, ''));
}

/** Whether an argument names a place, so that the answer doesn't say where the user is. */
export const namesPlace = (place: unknown): boolean => typeof place === 'string' && !isHere(place);

/** A place the model named, or the user's location when it named none ("here"). */
export async function resolvePlace(c: Config, query: string | undefined, signal: AbortSignal): Promise<Place> {
  if (!query || isHere(query)) return currentPlace(c, signal);
  const near = await currentPlace(c, signal).catch(() => undefined);
  return geocode(query, signal, near);
}

/** How sure the location is, for the model to pass on: nothing for a geocoded name. */
export const sourceNote = (p: Place) =>
  p.source === 'ip'
    ? ' (approximate, from the IP address — the user can set location = "…" in the quail config for accuracy)'
    : p.source === 'config'
      ? ' (from the quail config)'
      : '';
