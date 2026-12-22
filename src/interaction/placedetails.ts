import { isSourceUrl } from './citations';
import { isPlainLine, plainLabel } from './plainline';

/**
 * What a search knows about a place beyond its name: shown in the list under the map, never seen by the model. Every
 * field comes from OpenStreetMap, where anyone can write it, so it is untrusted text.
 */
export interface PlaceDetails {
  /** What kind of place it is, in words: "thai restaurant". */
  kind?: string;
  address?: string;
  /** The opening hours as OpenStreetMap writes them: "Mo-Fr 07:00-18:00". The page puts them in words. */
  hours?: string;
  phone?: string;
  /** An http(s) address in the form isSourceUrl accepts. */
  website?: string;
}

/** The longest each line of text may be, in UTF-16 units. 255 is OpenStreetMap's own limit for a tag's value. */
export const PLACE_LIMITS = { kind: 80, address: 120, hours: 255, phone: 40 } as const;
const TEXT_KEYS = ['kind', 'address', 'hours', 'phone'] as const;

/**
 * The details a frame, a saved message or a tool result carries, as a fresh copy, or undefined when any part is not
 * exactly a PlaceDetails with something in it. It fails closed, as readMapDisplay does.
 */
export function readPlaceDetails(value: unknown): PlaceDetails | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const given = value as Record<string, unknown>;
  const keys = Object.keys(given);
  if (!keys.every((k) => k === 'website' || (TEXT_KEYS as readonly string[]).includes(k))) return undefined;
  const details: PlaceDetails = {};
  for (const key of TEXT_KEYS) {
    const text = given[key];
    if (text === undefined) continue;
    if (!isPlainLine(text, PLACE_LIMITS[key]) || !text) return undefined;
    details[key] = text;
  }
  if (given.website !== undefined) {
    if (!isSourceUrl(given.website)) return undefined;
    details.website = given.website;
  }
  return Object.keys(details).length ? details : undefined;
}

/** The first of the values a tag lists: OpenStreetMap separates several with semicolons. */
const firstOf = (text: string | undefined) => text?.split(';')[0].trim() || undefined;

/** A website tag as a link, or undefined. Mappers often leave the scheme out ("www.example.com"). */
function websiteLink(raw: string | undefined): string | undefined {
  const text = firstOf(raw);
  if (!text) return undefined;
  const address = /^[a-z0-9-]+(\.[a-z0-9-]+)+(\/|$)/i.test(text) ? `https://${text}` : text;
  try {
    const { href } = new URL(address);
    return isSourceUrl(href) ? href : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The details to show, from a place's tags as they are: text made plain and cut to its limit, the first of several
 * phones or websites, and nothing that can't be shown. Undefined when nothing is left. Hours too long to show whole
 * are left out, because cut hours could read as other hours.
 */
export function buildPlaceDetails(raw: PlaceDetails): PlaceDetails | undefined {
  const details: PlaceDetails = {};
  for (const key of TEXT_KEYS) {
    const text = plainLabel((key === 'phone' ? firstOf(raw.phone) : raw[key]) ?? '', PLACE_LIMITS[key]);
    if (text && !(key === 'hours' && text.endsWith('…'))) details[key] = text;
  }
  const website = websiteLink(raw.website);
  if (website) details.website = website;
  return readPlaceDetails(details);
}

/**
 * The link that dials a phone number, or undefined when the text is more than one plain number: an extension or
 * letters would dial something else. The "(0)" some countries write after the country code is not dialled.
 */
export function telLink(phone: string): string | undefined {
  const number = phone.replace(/^(\+\d+\s*)\(0\)/, '$1').replace(/[\s().\-/\u2010-\u2015]/g, '');
  return /^\+?\d{3,15}$/.test(number) ? `tel:${number}` : undefined;
}
