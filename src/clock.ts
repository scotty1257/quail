/**
 * The date and time as quail shows them to the model. They live here, below the tools, so the prompt builder, the
 * start-of-day briefing and the `now` tool share one format without importing a tool module. Both take `now` so a
 * test can pin the time.
 */

const DATE: Intl.DateTimeFormatOptions = { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' };

/** The date alone: stable for a whole day, so it can sit in a cacheable system prompt. */
export function todayString(now = new Date()): string {
  return now.toLocaleDateString(undefined, DATE);
}

/** The date, the time to the minute and the time zone, for the per-message `<context>` block. */
export function nowString(now = new Date()): string {
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return `${todayString(now)}, ${now.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })} (${tz})`;
}
