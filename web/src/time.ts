/** A message's time as the transcript shows it: the short text, and what the `<time>` element and its tooltip carry. */
export interface MessageTime {
  /** Today: the time alone. Earlier this year: the day and month too. Before that: the year as well. */
  text: string;
  /** The same moment for machines (`<time datetime>`). */
  iso: string;
  /** The whole date and the time, for the tooltip. */
  full: string;
}

/** The largest time a Date holds, in milliseconds either side of 1970. */
const MAX_DATE_MS = 8.64e15;

type Shape = 'clock' | 'day' | 'dayAndYear' | 'full';

const SHAPES: Record<Shape, Intl.DateTimeFormatOptions> = {
  clock: { timeStyle: 'short' },
  day: { day: 'numeric', month: 'short' },
  dayAndYear: { day: 'numeric', month: 'short', year: 'numeric' },
  full: { dateStyle: 'full', timeStyle: 'short' },
};

const formatters = new Map<string, Intl.DateTimeFormat>();

/**
 * The formatter for one shape of time in one locale, built once: building one costs about 50 µs, and every message on
 * the page asks for three. A formatter keeps the time zone it was built in, so the zone is part of its key and a Mac
 * that travels gets new ones. The clock's offset wouldn't do: two zones can share one in winter and not in summer.
 */
function formatter(shape: Shape, locale: string | undefined, zone: string): Intl.DateTimeFormat {
  const key = `${shape} ${locale ?? ''} ${zone}`;
  let made = formatters.get(key);
  if (!made) {
    made = new Intl.DateTimeFormat(locale, SHAPES[shape]);
    formatters.set(key, made);
  }
  return made;
}

/** The zone the reader's clock is in now, such as Europe/Paris. */
export const timeZone = (): string => new Intl.DateTimeFormat().resolvedOptions().timeZone;

/**
 * When a message was said, written the way the reader's locale writes it (the browser's own when `locale` is left
 * out). "Today" is the reader's calendar day, not the last 24 hours, so a message from 23:59 reads as yesterday's
 * once midnight has passed. A message with no time, or with something that is not one, has nothing to show: a saved
 * conversation from before quail kept times gets no made-up ones.
 *
 * The clock is the locale's own short time (09:15, or 9:15 AM), which Intl only gives on its own, so the date is
 * formatted apart and put before it.
 */
export function messageTime(at: number | undefined, now: number, locale?: string): MessageTime | undefined {
  if (typeof at !== 'number' || !Number.isFinite(at) || at < 0 || at > MAX_DATE_MS) return undefined;
  const said = new Date(at);
  const today = new Date(now);
  const sameYear = said.getFullYear() === today.getFullYear();
  const sameDay = sameYear && said.getMonth() === today.getMonth() && said.getDate() === today.getDate();
  const zone = timeZone();
  const write = (shape: Shape) => formatter(shape, locale, zone).format(said);
  const clock = write('clock');
  return {
    text: sameDay ? clock : `${write(sameYear ? 'day' : 'dayAndYear')}, ${clock}`,
    iso: said.toISOString(),
    full: write('full'),
  };
}
