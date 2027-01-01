import { wellFormed } from '../util/text';

/** An invitation, as a mail program reads it (RFC 5545 and 6047). */
export interface Invitation {
  /** `<first 32 characters of the effect's key>@<domain of the owner's address>`: the id of its mail as well. */
  readonly uid: string;
  readonly made: Date;
  readonly from: string;
  readonly to: readonly string[];
  readonly title: string;
  readonly place?: string;
  readonly notes?: string;
  readonly start: Date;
  /** For a whole day: the midnight after the last one. */
  readonly end: Date;
  readonly allDay: boolean;
}

const two = (n: number) => String(n).padStart(2, '0');
/** "20261231T120000Z". In UTC, so no table of time zones goes along and summer time is worked out already. */
const utc = (d: Date) => `${d.toISOString().slice(0, 19).replace(/[-:]/g, '')}Z`;
/** The day as the owner's clock has it: a whole day is a date and no moment, wherever it is read. */
const day = (d: Date) => `${d.getFullYear()}${two(d.getMonth() + 1)}${two(d.getDate())}`;

/** A text as a value: whatever could end its line is written as `\n` or is a space. */
const text = (s: string) =>
  wellFormed(s)
    .replace(/[\\;,]/g, (c) => `\\${c}`)
    .replace(/\r\n?|[\n\u2028\u2029]/g, '\\n')
    .replace(/\p{Cc}/gu, ' ');

/**
 * An address as a link. isMailAddress() lets `?`, `&` and `%` into a name, and a mail program would read what comes
 * behind those as further people or a text of its own (RFC 6068).
 */
const mailto = (address: string) => `mailto:${address.replace(/[^\w.!$'*+=~@-]/gu, encodeURIComponent)}`;

const MOST_BYTES_A_LINE = 75;

/** A line in pieces of at most 75 bytes, with no character cut in two. */
function folded(line: string): string {
  const pieces: string[] = [];
  let [now, bytes] = ['', 0];
  for (const c of line) {
    const more = Buffer.byteLength(c);
    if (bytes + more > MOST_BYTES_A_LINE) {
      pieces.push(now);
      [now, bytes] = [' ', 1];
    }
    now += c;
    bytes += more;
  }
  return [...pieces, now].join('\r\n');
}

/**
 * The text/calendar part of the mail. Every text in it is escaped and every address written as a link, so none can add a
 * property or a person. It throws for a time that is none.
 */
export function inviteText(i: Invitation): string {
  const when = i.allDay
    ? [`DTSTART;VALUE=DATE:${day(i.start)}`, `DTEND;VALUE=DATE:${day(i.end)}`]
    : [`DTSTART:${utc(i.start)}`, `DTEND:${utc(i.end)}`];
  return [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//quail//quail//EN',
    'METHOD:REQUEST',
    'BEGIN:VEVENT',
    `UID:${text(i.uid)}`,
    `DTSTAMP:${utc(i.made)}`,
    'SEQUENCE:0',
    ...when,
    `SUMMARY:${text(i.title)}`,
    ...(i.place ? [`LOCATION:${text(i.place)}`] : []),
    ...(i.notes ? [`DESCRIPTION:${text(i.notes)}`] : []),
    `ORGANIZER:${mailto(i.from)}`,
    ...i.to.map((a) => `ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:${mailto(a)}`),
    'END:VEVENT',
    'END:VCALENDAR',
    '',
  ]
    .map(folded)
    .join('\r\n');
}
