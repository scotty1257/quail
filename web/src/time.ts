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
  const clock = new Intl.DateTimeFormat(locale, { timeStyle: 'short' }).format(said);
  const day = new Intl.DateTimeFormat(locale, {
    day: 'numeric',
    month: 'short',
    ...(sameYear ? {} : { year: 'numeric' }),
  }).format(said);
  return {
    text: sameDay ? clock : `${day}, ${clock}`,
    iso: said.toISOString(),
    full: new Intl.DateTimeFormat(locale, { dateStyle: 'full', timeStyle: 'short' }).format(said),
  };
}
