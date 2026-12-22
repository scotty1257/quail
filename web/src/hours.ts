/**
 * OpenStreetMap opening hours ("Mo-Fr 07:00-18:00; Sa 08:00-12:00,13:00-17:00") in words. Only the shapes read here
 * without doubt are put in words; anything else (seasons, sunrise, comments, week numbers) is undefined, and the page
 * shows it as written, because wrong hours are worse than terse ones.
 */

/** A stretch a place is open, in minutes from the day's midnight. `to` is past 1440 when it closes the next morning. */
export interface Span {
  from: number;
  to: number;
}
/** Seven days, Monday first, each with the spans it is open; an empty day is closed. */
export type Week = Span[][];

const DAYS = ['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su'];
const NAMES = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const DAY = '(?:Mo|Tu|We|Th|Fr|Sa|Su|PH)';
const RULE = new RegExp(`^(${DAY}(?:\\s*-\\s*${DAY})?(?:\\s*,\\s*${DAY}(?:\\s*-\\s*${DAY})?)*)?\\s*:?\\s*(.*)$`);
/** A comma after a time and before a day starts another rule, which adds to the days before it. */
const NEXT_RULE = new RegExp(`(?<=\\d\\d:\\d\\d)\\s*,\\s*(?=${DAY})`);
const DAY_MINUTES = 24 * 60;

/** The days a selector names, as indexes from Monday; public holidays are left out, since a week has none to show. */
function daysOf(selector: string): number[] | undefined {
  const days: number[] = [];
  for (const part of selector.split(',')) {
    const [first, last = first] = part.split('-').map((d) => d.trim());
    if (first === 'PH' && last === 'PH') continue;
    const [from, to] = [DAYS.indexOf(first), DAYS.indexOf(last)];
    if (from < 0 || to < 0) return undefined;
    // "Sa-Mo" goes round the end of the week.
    for (let i = 0; i <= (to - from + 7) % 7; i++) days.push((from + i) % 7);
  }
  return days;
}

function spansOf(times: string): Span[] | undefined {
  if (times === 'off' || times === 'closed') return [];
  if (times === '24/7') return [{ from: 0, to: DAY_MINUTES }];
  const spans: Span[] = [];
  for (const part of times.split(',')) {
    const m = /^(\d{1,2}):([0-5]\d)\s*-\s*(\d{1,2}):([0-5]\d)$/.exec(part.trim());
    if (!m) return undefined;
    const from = Number(m[1]) * 60 + Number(m[2]);
    const end = Number(m[3]) * 60 + Number(m[4]);
    const to = end <= from ? end + DAY_MINUTES : end;
    if (from >= DAY_MINUTES || to > from + DAY_MINUTES) return undefined;
    spans.push({ from, to });
  }
  return spans;
}

/** The week a tag describes, or undefined when any part of it is not one of the simple shapes. */
export function parseHours(text: string): Week | undefined {
  const week: Week = DAYS.map(() => []);
  let named = false;
  const rules = text.split(';').filter((rule) => rule.trim());
  for (const rule of rules) {
    for (const [i, part] of rule.trim().split(NEXT_RULE).entries()) {
      const [, selector, times] = RULE.exec(part.trim()) ?? [];
      const days = selector ? daysOf(selector) : DAYS.map((_, day) => day);
      const spans = spansOf((times ?? '').trim());
      if (!days || !spans) return undefined;
      if (days.length) named = true;
      // A rule after a semicolon replaces the days it names; one after a comma adds to them.
      for (const day of days) week[day] = i === 0 ? spans : [...week[day], ...spans];
    }
  }
  return named ? week : undefined;
}

/** A time of day as the reader's clock writes it: "7 AM", "7:30 AM", "07:00". */
function clock(minutes: number, twelve: boolean): string {
  const hour = Math.floor(minutes / 60) % 24;
  const minute = String(minutes % 60).padStart(2, '0');
  if (!twelve) return `${String(hour).padStart(2, '0')}:${minute}`;
  return `${hour % 12 || 12}${minute === '00' ? '' : `:${minute}`} ${hour < 12 ? 'AM' : 'PM'}`;
}

function dayText(spans: Span[], twelve: boolean): string {
  if (!spans.length) return 'Closed';
  if (spans.some((s) => s.to - s.from === DAY_MINUTES)) return 'Open 24 hours';
  return spans.map((s) => `${clock(s.from, twelve)} – ${clock(s.to, twelve)}`).join(', ');
}

/** Hours in words: one line, and the week behind it when its days differ. */
export interface HoursText {
  line: string;
  week?: { days: string; hours: string }[];
}

/**
 * The words for a place's hours. `today` says the reader's day is the place's day too; without it the line names the
 * weekday, since a place someone else's side of the world may be a day ahead. Hours that can't be read are the line.
 */
export function hoursText(text: string, at: { now: Date; today: boolean; locale: string }): HoursText {
  const parsed = parseHours(text);
  if (!parsed) return { line: text };
  const twelve = new Intl.DateTimeFormat(at.locale, { hour: 'numeric' }).resolvedOptions().hour12 ?? false;
  const days = parsed.map((spans) => dayText(spans, twelve));
  if (days.every((d) => d === days[0])) {
    return { line: /^\d/.test(days[0]) ? `Every day ${days[0]}` : days[0] };
  }
  const index = (at.now.getDay() + 6) % 7;
  const week: { from: number; to: number; hours: string }[] = [];
  days.forEach((hours, day) => {
    const last = week.at(-1);
    if (last?.hours === hours) last.to = day;
    else week.push({ from: day, to: day, hours });
  });
  return {
    line: `${at.today ? 'Today' : NAMES[index]} ${days[index].replace(/^[CO]/, (c) => c.toLowerCase())}`,
    week: week.map(({ from, to, hours }) => ({
      days: from === to ? NAMES[from] : `${NAMES[from]} – ${NAMES[to]}`,
      hours,
    })),
  };
}
