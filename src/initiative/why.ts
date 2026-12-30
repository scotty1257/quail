import type { Reason, Said } from './weigh';
import { type Channel, WHEN } from './when';

/** What whyWords() needs of a row of the table `nudges`. */
export interface Explained {
  readonly said: Said;
  readonly channel?: Channel;
  /** What was so when its channel was chosen. */
  readonly weighed?: { readonly because: Reason; readonly meetingUntil?: number };
  readonly at: number;
  readonly by?: number;
  readonly shown?: number;
}

/** What code looks up to explain a row. What is left out isn't mentioned. */
export interface WhyFacts {
  /** The summary it would have waited for. */
  readonly digestAt?: number;
  /** The title of the meeting that was on, while the calendar still has it. */
  readonly meeting?: string;
  /** The wish it meets, in the owner's words. */
  readonly wish?: string;
  /** How often quail had interrupted in the 24 hours before. */
  readonly times?: number;
  /** The address the mail gives as its own. */
  readonly from?: string;
  /** The way a time to leave was worked out from. */
  readonly way?: { readonly from: string; readonly seconds: number; readonly by: 'car' | 'bike' | 'foot' };
  /** The mails it had read. */
  readonly mails?: readonly { readonly from: string; readonly at: number }[];
  /** What else it had looked up: "when you are free on Thursday". */
  readonly looked?: readonly string[];
  /** The model that judged runs on this Mac. */
  readonly here?: boolean;
}

const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];
const FEW = ['no', 'a', 'two', 'three', 'four', 'five', 'six'];
/** Of more mails than this only the last one's time is given. */
const MOST_TIMES = 6;

/** "13:30" on this Mac's clock. Made by hand: toLocaleString() gives another text under another language. */
export function clockSaid(at: number): string {
  const d = new Date(at);
  return `${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/** "31 December". */
export function daySaid(at: number): string {
  const d = new Date(at);
  return `${d.getDate()} ${MONTHS[d.getMonth()]}`;
}

/** Whether two times are on one day of this Mac's calendar. */
export const isSameDay = (a: number, b: number): boolean => new Date(a).toDateString() === new Date(b).toDateString();

/** "13:30" for a time on the same day as `day`, else "31 December, 13:30": the page and the terminal say the same. */
function timeSaid(at: number, day: number): string {
  return isSameDay(at, day) ? clockSaid(at) : `${daySaid(at)}, ${clockSaid(at)}`;
}

/** "9:12 and 10:00", "7:12, 9:12 and 10:12". */
const listSaid = (items: readonly string[]): string =>
  items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`;

function lossSaid(loss: Said['loss']): string | undefined {
  if (loss === 'serious') return 'You would really mind missing it.';
  return loss === 'real' ? 'You would mind missing it.' : undefined;
}

const interrupted = (n: Explained): boolean => n.channel === 'break' || n.channel === 'now';

/** Until when it is of use, or that the summary would have come too late. */
function untilSaid(n: Explained, digestAt: number | undefined, day: number): string | undefined {
  if (n.by !== undefined) return `It is no use after ${timeSaid(n.by, day)}.`;
  const { fades } = n.said;
  if (!interrupted(n) || digestAt === undefined || digestAt - n.at < WHEN.half[fades]) return undefined;
  return `It loses its use within ${fades}, so the summary at ${timeSaid(digestAt, day)} was too late.`;
}

/** The meeting it waited for. One it was said in the middle of, or that ended after it, was no reason. */
function meetingSaid(n: Explained, title: string | undefined, day: number): string | undefined {
  const until = n.weighed?.meetingUntil;
  if (until === undefined || n.channel !== 'break' || n.shown === undefined || n.shown < until) return undefined;
  return `You were in ${title ?? 'a meeting'} until ${timeSaid(until, day)}, so quail waited for that.`;
}

/** What kept it from being louder. */
function heldSaid(n: Explained, f: WhyFacts): string | undefined {
  const because = n.weighed?.because;
  switch (because) {
    case 'quiet-hours':
      return 'It came during your quiet hours.';
    case 'day-limit':
      return f.times
        ? `Quail had already interrupted you ${f.times === 1 ? 'once' : `${f.times} times`} that day.`
        : undefined;
    case 'old':
      return 'It was already a day old when quail saw it.';
    case 'read':
      return 'You had read it already.';
    case 'tone':
      return n.channel === 'silent'
        ? "You said you don't want to hear of this."
        : 'You said this can wait for the summary.';
    case 'standing-yes':
      return 'Quail did it by itself, so it only tells you.';
  }
  // A stranger's mail that met a wish may have been said at a pause, and then these would not be true.
  if (interrupted(n)) return undefined;
  if (because === 'stranger') return "You have never written to them, so it didn't interrupt you.";
  if (because === 'invitation') return "You haven't said yes to this event, so it didn't interrupt you.";
  if (because !== 'unproven') return undefined;
  const checked = f.from ? `that it really comes from ${f.from}` : 'who it really comes from';
  return `Quail couldn't check ${checked}, so it didn't interrupt you.`;
}

/** How leaveAt() came to its time. */
function waySaid({ from, seconds, by }: NonNullable<WhyFacts['way']>): string {
  const minutes = Math.round(seconds / 60);
  const length = `${minutes} minute${minutes === 1 ? '' : 's'} ${by === 'foot' ? 'on foot' : `by ${by}`}`;
  return `${length} from ${from}, a quarter more to be safe, and ten minutes to spare.`;
}

/** "two mails from ana@example.com, 9:12 and 10:00" */
function mailsSaid(from: string, times: readonly number[], day: number): string {
  const said = times.toSorted((a, b) => a - b).map((at) => timeSaid(at, day));
  const count = `${FEW[said.length] ?? said.length} mail${said.length === 1 ? '' : 's'} from ${from}`;
  return `${count}, ${said.length > MOST_TIMES ? `the last at ${said.at(-1)}` : listSaid(said)}`;
}

/** What it had read when it said so, with the mails of one person together. */
function readSaid(f: WhyFacts, day: number): string | undefined {
  const times = new Map<string, number[]>();
  for (const { from, at } of f.mails ?? []) times.set(from, [...(times.get(from) ?? []), at]);
  const all = [...[...times].map(([from, sent]) => mailsSaid(from, sent, day)), ...(f.looked ?? [])];
  return all.length ? `It read: ${all.join('; ')}.` : undefined;
}

function judgeSaid({ by, model }: Said, here: boolean | undefined): string {
  if (model) return `Judged by ${model}${here ? ' on this Mac' : ''}.`;
  return by === 'model' ? 'Judged by a model.' : 'Worked out by code.';
}

/**
 * "Why now?" and "why not?", in lines made by code from the row: what missing it would cost, what it waited for or was
 * held back by, and what it was worked out from. A model writes none of it.
 */
export function whyWords(n: Explained, f: WhyFacts): string[] {
  const day = n.shown ?? n.at;
  const lines = [
    [lossSaid(n.said.loss), untilSaid(n, f.digestAt, day)],
    [meetingSaid(n, f.meeting, day), f.wish && `You asked to be told: "${f.wish}".`, heldSaid(n, f)],
    [f.way && waySaid(f.way), readSaid(f, day), judgeSaid(n.said, f.here)],
  ];
  return lines.map((sentences) => sentences.filter(Boolean).join(' ')).filter(Boolean);
}
