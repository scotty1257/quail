import { z } from 'zod';

/**
 * What a summary holds, as it is kept in the table `digests`, and how it is read back. In a file of its own: the page
 * bundles the type, and src/initiative/digest.ts, which makes one, loads much that only the engine has.
 */

export interface DigestBody {
  /** 'Monday 28 December' */
  heading: string;
  /** Today until 14:00, else tomorrow. */
  day: 'today' | 'tomorrow';
  /** `title` is whoever wrote the event's. `leave` and `note` are quail's own sentences. */
  events: { external: string; time: string; title: string; leave?: string; note?: string }[];
  weather?: string;
  /** What is due by the end of that day, or was before. */
  reminders: string[];
  moreReminders: number;
  /** Those with something in them. `more`: how many lines are in it beyond `nudges`; their rows name this summary too. */
  parts: { heading: string; nudges: number[]; more: number }[];
  /** News of missions, by title. */
  missions: string[];
  /** What a standing yes let through since the last summary, by effect, in the order of didLines(). */
  did: number[];
  /** Goes out by itself before that day is over, by effect. */
  held: number[];
  /** Cards that wait for the owner's yes. */
  waiting: number;
  /** Mails quail saw no reason to mention. */
  quiet: number;
  /** What quail couldn't read, in sentences. While there is one, nothing says that the day is empty. */
  unread: string[];
  /** What quail gave up since the last summary, in its own sentences. */
  failed: string[];
}

const DIGEST_BODY = z.object({
  heading: z.string(),
  day: z.enum(['today', 'tomorrow']),
  events: z.array(
    z.object({
      ...{ external: z.string(), time: z.string(), title: z.string() },
      ...{ leave: z.string().optional(), note: z.string().optional() },
    }),
  ),
  weather: z.string().optional(),
  reminders: z.array(z.string()),
  moreReminders: z.int().default(0),
  parts: z.array(z.object({ heading: z.string(), nudges: z.array(z.int()), more: z.int() })),
  missions: z.array(z.string()),
  ...{ did: z.array(z.int()), held: z.array(z.int()), waiting: z.int(), quiet: z.int() },
  unread: z.array(z.string()).default([]),
  failed: z.array(z.string()).default([]),
}) satisfies z.ZodType<DigestBody>;

/** A summary as the table has it; undefined when it can't be read. */
export const parseDigestBody = (body: unknown): DigestBody | undefined => DIGEST_BODY.safeParse(body).data;
