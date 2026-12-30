/** How loudly quail says something: at once, between two things the owner does, in the summary, or not at all. */
export const CHANNELS = ['silent', 'digest', 'break', 'now'] as const;
export type Channel = (typeof CHANNELS)[number];
/** What it costs the owner never to hear of it. */
export type Loss = 'nothing' | 'small' | 'real' | 'serious';
/** How fast telling them loses its use. */
export type Fades = 'minutes' | 'hours' | 'days';
/** How sure the model or the rule is that the owner would be glad. */
export type Welcome = 'unlikely' | 'maybe' | 'likely' | 'sure';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** The starting numbers. Judgement, tried on the cases in the test and a made-up owner, not measured on a real one. */
export const WHEN = {
  /** What "sure" and the rest stand for, before gladOf pulls it down. */
  said: { unlikely: 0.15, maybe: 0.4, likely: 0.7, sure: 0.9 },
  loss: { nothing: 0, small: 1, real: 3, serious: 8 },
  /** Half of its use is gone after this long. */
  half: { minutes: 20 * MINUTE, hours: 4 * HOUR, days: 72 * HOUR },
  /** What an unwanted one costs. */
  wrong: { digest: 0.2, break: 1, now: 1.6 },
  /** What even a wanted one costs: the owner stops what they do. */
  base: { digest: 0, break: 0.3, now: 0.5 },
  /** What each interruption of the last hours adds to the next, and how fast that wears off. */
  dose: { each: 0.35, half: 3 * HOUR },
  /** Interrupting a meeting costs this many times as much. */
  meeting: 2.5,
  /** How long the next pause is away, when nobody knows. */
  pauseIn: 25 * MINUTE,
} as const;

/** Something quail could say, as code and the model weighed it. */
export interface Weighed {
  /** How likely the owner is glad to hear it, 0 to 1 (gladOf). */
  readonly glad: number;
  readonly loss: Loss;
  readonly fades: Fades;
  /** When it happened, or when it is meant to be said. Its use fades from here, not from when quail got to it. */
  readonly at: number;
  /** No use after this time. */
  readonly by?: number;
  /** The loudest it may be: a stranger's mail never interrupts. */
  readonly most: Channel;
  /** The quietest it may be: the owner asked to be told. */
  readonly least: Channel;
  /** Set by code, never by a model: it passes the quiet hours and the day's limit. */
  readonly pressing: boolean;
}

/** What code knows of the moment. */
export interface Moment {
  readonly now: number;
  readonly digestAt: number;
  /** Set between the quiet hours: when they end. */
  readonly quietUntil?: number;
  /** Set during an event with other people: when it ends. */
  readonly meetingUntil?: number;
  /** When quail interrupted in the last 24 hours, with whatever it was (the table `notices`). */
  readonly told: readonly number[];
  readonly perDay: number;
}

/** How quail says something, and what each way would have been worth. */
export interface Choice {
  channel: Channel;
  /** Why it wasn't louder, in the words of `why` on the page. */
  because: 'worth' | 'quiet-hours' | 'day-limit' | 'held-down' | 'asked';
  worth: Record<Channel, number>;
}

const rank = (c: Channel): number => CHANNELS.indexOf(c);
/** The quieter of two. */
export const quieter = (a: Channel, b: Channel): Channel => (rank(a) <= rank(b) ? a : b);

/** Models think people are gladder to be told than they are, so what they say is pulled down. `start` is the kind's. */
export function gladOf(said: Welcome, start: number): number {
  const p = WHEN.said[said];
  return 1 / (1 + Math.exp(-(0.8 * Math.log(p / (1 - p)) - 0.8 + start) / 1.3));
}

/** What the interruptions so far add to the cost of one more. */
export const doseOf = (told: readonly number[], now: number): number =>
  told.reduce((sum, at) => sum + WHEN.dose.each * 0.5 ** (Math.max(0, now - at) / WHEN.dose.half), 0);

/** What telling it on this channel is worth to the owner. Silence is worth 0. */
export function worthOf(w: Weighed, m: Moment, channel: Channel): number {
  if (channel === 'silent') return 0;
  const heard = { now: m.now, break: m.meetingUntil ?? m.now + WHEN.pauseIn, digest: m.digestAt }[channel];
  const kept = w.by !== undefined && heard > w.by ? 0 : 0.5 ** (Math.max(0, heard - w.at) / WHEN.half[w.fades]);
  const busy = channel === 'now' && m.meetingUntil !== undefined ? WHEN.meeting : 1;
  const dose = channel === 'digest' ? 0 : doseOf(m.told, m.now);
  const cost = (1 - w.glad) * WHEN.wrong[channel] * busy + WHEN.base[channel] * busy + dose;
  return w.glad * WHEN.loss[w.loss] * kept - cost;
}

/** How to say it. The best channel that is allowed; between two as good, the quieter one. */
export function channelFor(w: Weighed, m: Moment): Choice {
  const worth = Object.fromEntries(CHANNELS.map((c) => [c, worthOf(w, m, c)])) as Record<Channel, number>;
  const quiet = m.quietUntil !== undefined && !w.pressing;
  const full = m.told.length >= m.perDay && !w.pressing;
  const top = quiet || full ? quieter(w.most, 'digest') : w.most;
  const best = CHANNELS.reduce(
    (a, c) => (rank(c) <= rank(top) && worth[c] > worth[a] + 1e-9 ? c : a),
    'silent' as Channel,
  );
  const wished = CHANNELS.reduce((a, c) => (worth[c] > worth[a] + 1e-9 ? c : a), w.least);
  const channel = rank(best) < rank(w.least) ? quieter(w.least, top) : best;
  if (rank(wished) <= rank(channel)) return { channel, because: rank(best) < rank(w.least) ? 'asked' : 'worth', worth };
  // What a rule held back is in the summary, so nothing the owner might have wanted goes without a trace. Only their own
  // "Never" (most: 'silent') keeps it out.
  const because =
    rank(w.most) <= rank('digest') ? 'held-down' : quiet ? 'quiet-hours' : full ? 'day-limit' : 'held-down';
  return { channel: channel === 'silent' && top !== 'silent' ? 'digest' : channel, because, worth };
}
