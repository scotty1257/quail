import { createHash } from 'node:crypto';
import type { Config } from '../config';
import type { Meeting } from '../keeper/agenda';
import { geocode, NotOnMap, type Place } from '../tools/location/geocode';
import { travelSeconds } from '../tools/location/route';
import { haversine } from '../tools/location/units';

/**
 * When to leave (3.3 of docs/superpowers/specs/2026-12-27-assistant/spec-initiative.md): where the owner sets out from,
 * and how long the way takes, by the same OpenStreetMap servers the chat's `route` tool asks. Only the place of an event
 * the owner said yes to is sent there (the caller sees to that), and only the words of the place and of the start: no
 * title, no time, nobody's name.
 */

export interface Way {
  /** Where the owner sets out, as the map found it. */
  from: string;
  /** Where they go, as the map found it, so that a wrong guess shows. */
  to: string;
  seconds: number;
  by: 'car' | 'bike' | 'foot';
}

const HOUR = 3_600_000;
/** An event that ends this soon before the next is where the owner sets out from. */
const STRAIGHT_ON_MS = 2 * HOUR;
/** Nearer than this is no way to leave for; farther is a journey, which a reminder to leave doesn't plan. */
const NEAREST_M = 300;
const FARTHEST_M = 300_000;

/** What can't be a place on a map: a link, an online call, a room in a building. */
const NO_PLACE = [
  /^[a-z][\w+.-]*:\/\//i,
  /^(?:www\.|[\w-]+\.)+(?:com|org|net|io|us|se|de|nl|uk|eu)(?:\/|$)/i,
  /\b(?:zoom|teams|meet|webex|skype|facetime|whereby|online|virtual|remote)\b/i,
  /\b(?:phone|call|telephone)\b/i,
  /\b(?:room|rum|raum|zaal)\b/i,
];

/** A phone number: digits with the signs people write between them, and nothing else. */
const PHONE = /^\+?[\d\s()./-]{6,}$/;

/** Pure: whether a text can be an address: not a link, a phone number or a room. */
export function isAddress(place: string): boolean {
  const text = place.trim();
  if (text.length < 3 || !/\p{L}/u.test(text) || PHONE.test(text)) return false;
  return !NO_PLACE.some((pattern) => pattern.test(text));
}

/** An address the owner can set out from, and not only a town: "Delft" is where they live, not where they leave. */
const isStreetAddress = (text: string): boolean => isAddress(text) && /\d/.test(text);

/** Pure: 8 characters that stand for where the owner leaves from and how. Another start gives another reminder. */
export function wayKey(from: string, by: Way['by']): string {
  return createHash('sha256').update(`${by}\n${from.trim()}`).digest('hex').slice(0, 8);
}

/** The owner's usual start: assistant.travelFrom, else their location when that is an address. */
function homeOf(config: Pick<Config, 'location' | 'assistant'>): string | undefined {
  const from = config.assistant.travelFrom.trim();
  if (from) return from;
  const location = config.location.trim();
  return isStreetAddress(location) ? location : undefined;
}

/**
 * Pure: where the owner sets out for `m`. From the place of the accepted event before it, if that ends less than two
 * hours earlier; else from assistant.travelFrom; else from the location, when that is an address and not only a town.
 * Undefined: quail can't say when to leave, only when it starts.
 */
export function fromFor(
  config: Pick<Config, 'location' | 'assistant'>,
  meetings: readonly Meeting[],
  m: Meeting,
): { from: string; prior?: Meeting } | undefined {
  const prior = meetings
    .filter(
      (e) =>
        e.external !== m.external &&
        e.accepted === true &&
        !e.allDay &&
        e.end <= m.start &&
        m.start - e.end < STRAIGHT_ON_MS &&
        isAddress(e.place),
    )
    .toSorted((a, b) => b.end - a.end)[0];
  if (prior) return { from: prior.place.trim(), prior };
  const home = homeOf(config);
  return home ? { from: home } : undefined;
}

/** A place as the map found it, short: "Kungsgatan 12, Stockholm". */
function shortName(p: Place): string {
  const town = p.town?.split(', ')[0];
  return p.street ? [p.street, town].filter(Boolean).join(', ') : p.label;
}

/**
 * How far apart the questions to Nominatim are: its usage policy allows one a second. A test sets it lower. The ways
 * themselves are worked out one after another (wayTo), so the keeper's jobs never ask at once.
 */
export const MAP_PACE = { gapMs: 1000 };
let lastAsked = 0;
let ways: Promise<unknown> = Promise.resolve();

/** Waits until the last question to Nominatim is `gapMs` ago, or the signal ends. */
async function inTurn(signal: AbortSignal): Promise<void> {
  const wait = lastAsked + MAP_PACE.gapMs - Date.now();
  if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
  signal.throwIfAborted();
  lastAsked = Date.now();
}

/** The place the map finds for the words, or undefined when it knows none. A server that doesn't answer throws. */
async function onMap(words: string, signal: AbortSignal, near?: Place): Promise<Place | undefined> {
  try {
    await inTurn(signal);
    return await geocode(words, signal, near);
  } catch (e) {
    if (e instanceof NotOnMap) return undefined;
    throw e;
  }
}

/**
 * The way to an event's place: from `from`, or the owner's usual start when that is undefined, by
 * assistant.travelBy. Undefined when the place is a link, a room or something the map doesn't know, or is under 300 m
 * or over 300 km away. It throws when the map doesn't answer, so the job is tried again.
 */
export function wayTo(
  config: Config,
  place: string,
  from: string | undefined,
  signal: AbortSignal,
): Promise<Way | undefined> {
  const asked = ways.then(() => {
    signal.throwIfAborted();
    return findWay(config, place, from, signal);
  });
  ways = asked.catch(() => undefined);
  return untilStopped(asked, signal);
}

/** The answer, or a refusal as soon as the signal ends: a way stopped while it waits for the one ahead stops at once. */
function untilStopped<T>(answer: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(signal.reason);
    signal.addEventListener('abort', stop, { once: true });
    answer.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
  });
}

async function findWay(
  config: Config,
  place: string,
  from: string | undefined,
  signal: AbortSignal,
): Promise<Way | undefined> {
  const by = config.assistant.travelBy;
  const start = from ?? homeOf(config);
  if (by === 'off' || !start || !isAddress(place)) return undefined;
  const a = await onMap(start, signal);
  const b = a && (await onMap(place, signal, a));
  if (!a || !b) return undefined;
  const metres = haversine(a, b);
  if (metres < NEAREST_M || metres > FARTHEST_M) return undefined;
  const seconds = await travelSeconds(a, b, by, signal);
  return seconds === undefined ? undefined : { from: shortName(a), to: shortName(b), seconds, by };
}
