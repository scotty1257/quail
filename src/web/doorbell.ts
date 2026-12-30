import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import type { PhoneAnswer, Posted } from '../doorbell/types';
import { answer, passkeyPrincipal, principalOf, signInOf } from './auth';
import { listPasskeys, passkeyById } from './passkeys';
import {
  type PushNote,
  type PushOptions,
  phonesReached,
  pushToAll,
  pushToOne,
  subscribe,
  unsubscribe,
  vapidKey,
} from './push';

/**
 * The doorbell on quail web (core 12.6): the server's side of the way from the Mac to the owner's phone. The Mac puts
 * the whole list of what waits for the owner, the phone reads it and answers, and the Mac fetches the answers. The
 * server only shows and rings: it judges no answer, and a yes is signed by the phone's passkey for the Mac to check.
 *
 * Security-sensitive, and it fails closed. The list is in this process's memory alone: never in the database, a log or
 * a file, so a restart empties it and the Mac sends it again. The Mac's routes take its device token (quail remote
 * login) and nothing a browser holds; the phone's take a passkey sign-in, and a POST from the page's own Origin. A
 * request whose sign-in, Origin or body can't be read is refused.
 */

/** The most cards one list may hold. src/keeper/cards.ts keeps within it. */
export const MAX_CARDS = 30;
/** The largest list the Mac may put, in bytes of its request: src/keeper/cards.ts keeps within 190,000. */
export const MAX_CARDS_BYTES = 200_000;
/** An answer from the phone is a WebAuthn assertion of a few kilobytes and, for a reply, the owner's words. */
const MAX_ANSWER_BYTES = 64 * 1024;
/** The longest reply taken from the phone. */
const MAX_REPLY = 4000;
/** How long the Mac's request for answers waits for one before it is answered with none. */
export const ANSWER_WAIT_MS = 25_000;
/** How long the phone's answer waits for the Mac to take it before the phone is told the Mac is asleep. */
export const PICKUP_MS = 3000;
/** The answers kept for a Mac that sleeps. Older ones go first; the Mac asks for what it missed when it wakes. */
const MAX_ANSWERS = 200;
/** At most one push for cards in this long: a second card a minute later rings no more. */
export const CARD_RING_GAP_MS = 10 * 60_000;
/** setTimeout's longest wait; a ring further away is looked at again then. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** What the phone is told when its answer reached the Mac. */
export const MAC_HAS_IT = 'The Mac has it.';
/** What the phone is told when no Mac took its answer: it waits here for the Mac. */
export const MAC_ASLEEP = 'Your Mac is asleep. It does this when it wakes.';

/**
 * A told card whose name begins so is a nudge that it is time to leave (spec-initiative), and its push says so. Posted
 * has no kind, so the Mac names a leave nudge `nudge:leave:<id>`; every other nudge is `nudge:<id>`.
 */
export const LEAVE_PREFIX = 'nudge:leave:';

const time = z.number().int().nonnegative();
const shownSchema = z
  .object({
    title: z.string(),
    rows: z.array(z.object({ label: z.string(), value: z.string() }).strict()),
    body: z.string().optional(),
    files: z
      .array(
        z
          .object({
            name: z.string(),
            path: z.string(),
            size: z.number(),
            sha256: z.string(),
            start: z.string().optional(),
          })
          .strict(),
      )
      .optional(),
  })
  .strict();
const postedSchema = z
  .object({
    name: z.string().min(1).max(200),
    what: z.enum(['waiting', 'held', 'question', 'told']),
    shown: shownSchema,
    why: z.string().optional(),
    because: z.array(z.string()),
    due: time.optional(),
    until: time,
    ring: time.optional(),
    choices: z.array(z.string()).optional(),
    nonce: z
      .string()
      .regex(/^[\w-]{16,100}$/)
      .optional(),
  })
  .strict();
const cardsSchema = z.object({ cards: z.array(postedSchema) }).strict();
const name = z.string().min(1).max(200);
/** The browser's whole WebAuthn answer, passed on to the Mac unjudged: an object, whatever is in it. */
const signed = z.record(z.string(), z.unknown());
const answerSchema = z.union([
  z.object({ say: z.literal('pause') }).strict(),
  z.object({ name, say: z.enum(['no', 'stop']) }).strict(),
  z.object({ name, say: z.literal('yes'), signed }).strict(),
  z.object({ name, say: z.literal('reply'), text: z.string().min(1).max(MAX_REPLY), signed }).strict(),
]);

/** Which cards each answer may name: a yes is to a card that waits, a reply to a question, a stop to what is held. */
const ANSWERS_TO: Record<Exclude<PhoneAnswer['say'], 'pause'>, readonly Posted['what'][]> = {
  yes: ['waiting'],
  reply: ['question'],
  stop: ['held'],
  no: ['waiting', 'question', 'told'],
};

/** One answer from the phone, numbered. Numbers only go up, across restarts too: they start at the server's clock. */
export interface Answered {
  n: number;
  at: number;
  answer: PhoneAnswer;
}

interface Waiter {
  after: number;
  done: (answers: Answered[]) => void;
}

export interface DoorbellOptions {
  /** The page's origin, exactly as the browser sends it. */
  origin: string;
  /** The tests move the clock. */
  now?: () => number;
  /** Rings every phone, or one. Default: web push (src/web/push.ts). */
  ring?: (n: PushNote, endpoint?: string) => Promise<unknown>;
  /** How push sends; the tests give a fake fetch. */
  push?: Omit<PushOptions, 'origin'>;
  /** ANSWER_WAIT_MS and PICKUP_MS, shorter in the tests. */
  answerWaitMs?: number;
  pickupMs?: number;
}

/** The text of a push for these due cards. The card's own words never stand on a locked phone. */
export function ringNote(card: Pick<Posted, 'name' | 'what' | 'due'>): PushNote {
  switch (card.what) {
    case 'held':
      return {
        title: 'Quail is about to send something',
        body: card.due === undefined ? 'It goes out soon.' : `It goes out at ${clockTime(card.due)}.`,
      };
    case 'told':
      return card.name.startsWith(LEAVE_PREFIX)
        ? { title: 'Time to leave', body: 'Open quail to see where.' }
        : { title: 'Quail has something for you', body: 'Open quail to see it.' };
    default:
      return { title: 'Quail is waiting for you', body: 'An action needs your answer.' };
  }
}

/** A time of day, as the server's clock (TZ) reads it: 14:32. */
const clockTime = (at: number): string =>
  new Date(at).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false });

/**
 * The doorbell's state: the list, the answers, who waits for them and what was rung. In memory alone; a new one, as at
 * a restart, is empty.
 */
export class Doorbell {
  private cards: Posted[] = [];
  /** When the Mac last put a list, and when it was last heard at all. */
  private posted?: number;
  private heard?: number;
  /** The Mac's requests for answers that are open now. */
  private readonly waiters = new Set<Waiter>();
  private answers: (Answered & { taken: boolean })[] = [];
  private nextAnswer: number;
  /** The `ring` each card was rung for, by name, so a list sent again rings nothing twice. */
  private readonly rung = new Map<string, number>();
  private lastCardRing = Number.NEGATIVE_INFINITY;
  private timer?: NodeJS.Timeout;
  private stopped = false;

  constructor(readonly o: DoorbellOptions) {
    this.nextAnswer = this.now() + 1;
  }

  now(): number {
    return this.o.now?.() ?? Date.now();
  }

  /** Takes the Mac's whole list in place of the last one, and rings for what is due. */
  put(cards: Posted[]): void {
    const now = this.now();
    this.cards = cards;
    this.posted = now;
    this.heard = now;
    const names = new Set(cards.map((c) => c.name));
    for (const was of this.rung.keys()) if (!names.has(was)) this.rung.delete(was);
    this.ringSoon();
  }

  /** Rings for what is due, where nothing that goes wrong can end the process: a ring is never worth a crash. */
  private ringSoon(): void {
    this.ringDue().catch(() => {});
  }

  /** The cards to show now: those whose time isn't over, without what the phone has no use for. */
  shown(): Omit<Posted, 'ring'>[] {
    const now = this.now();
    return this.cards.filter((c) => c.until > now).map(({ ring: _ring, ...card }) => card);
  }

  /** When the list came, and when the Mac was last heard: now, while it waits for answers. */
  lastHeard(): { posted?: number; heard?: number } {
    return { posted: this.posted, heard: this.waiters.size > 0 ? this.now() : this.heard };
  }

  /** The whole list as the Mac put it, `ring` and cards past their time too. */
  list(): readonly Posted[] {
    return this.cards;
  }

  /** A card on the list, past its time too: a No that comes late still finds it. */
  card(name: string): Posted | undefined {
    return this.cards.find((c) => c.name === name);
  }

  /**
   * Keeps the phone's answer for the Mac, and resolves once the Mac took it, or after `pickupMs` with none: whether a
   * Mac had it.
   */
  async give(a: PhoneAnswer): Promise<boolean> {
    const entry = { n: this.nextAnswer++, at: this.now(), answer: a, taken: false };
    this.answers.push(entry);
    if (this.answers.length > MAX_ANSWERS) this.answers.splice(0, this.answers.length - MAX_ANSWERS);
    for (const w of [...this.waiters]) this.answerWaiter(w);
    if (entry.taken) return true;
    const pickupMs = this.o.pickupMs ?? PICKUP_MS;
    const deadline = Date.now() + pickupMs;
    while (!entry.taken && Date.now() < deadline && !this.stopped) {
      await new Promise((r) => setTimeout(r, Math.min(50, pickupMs)));
    }
    return entry.taken;
  }

  /** The answers after `after`, at once when there are some, else when one comes or the wait is over. */
  answersAfter(after: number, gone: AbortSignal): Promise<Answered[]> {
    this.heard = this.now();
    const ready = this.after(after);
    if (ready.length || this.stopped) return Promise.resolve(this.take(ready));
    return new Promise((resolve) => {
      const waiter: Waiter = {
        after,
        done: (answers) => {
          clearTimeout(timeout);
          this.waiters.delete(waiter);
          this.heard = this.now();
          resolve(answers);
        },
      };
      const timeout = setTimeout(() => waiter.done([]), this.o.answerWaitMs ?? ANSWER_WAIT_MS);
      gone.addEventListener('abort', () => waiter.done([]), { once: true });
      this.waiters.add(waiter);
    });
  }

  private after(n: number) {
    return this.answers.filter((a) => a.n > n);
  }

  private take(answers: (Answered & { taken: boolean })[]): Answered[] {
    return answers.map((a) => {
      a.taken = true;
      return { n: a.n, at: a.at, answer: a.answer };
    });
  }

  private answerWaiter(w: Waiter) {
    const ready = this.after(w.after);
    if (ready.length) w.done(this.take(ready));
  }

  /**
   * Rings for every card whose `ring` has come and whose time isn't over, once each: a told one for itself, the others
   * at most once in ten minutes together. Then waits for the next. A ring that fails is not tried again: the card is
   * still on the page.
   */
  async ringDue(): Promise<void> {
    if (this.stopped) return;
    const now = this.now();
    const due = this.cards.filter((c) => c.ring !== undefined && c.ring <= now && c.until > now);
    const fresh = due.filter((c) => this.rung.get(c.name) !== c.ring);
    for (const c of fresh) this.rung.set(c.name, c.ring as number);
    const send = this.o.ring ?? ((n: PushNote) => pushToAll(n, { ...this.o.push, origin: this.o.origin }));
    const ring = (n: PushNote) => Promise.resolve().then(() => send(n));
    const rings: Promise<unknown>[] = fresh.filter((c) => c.what === 'told').map((c) => ring(ringNote(c)));
    const cards = fresh.filter((c) => c.what !== 'told');
    if (cards.length && now - this.lastCardRing >= CARD_RING_GAP_MS) {
      this.lastCardRing = now;
      // What needs an answer rings before what only goes out.
      rings.push(ring(ringNote(cards.find((c) => c.what !== 'held') ?? cards[0])));
    }
    this.schedule();
    await Promise.allSettled(rings);
  }

  /** Rings the phone that just turned notifications on, so it is known to be reached. */
  welcome(endpoint: string): Promise<unknown> {
    const n = { title: 'Notifications from quail are on', body: 'Quail rings here when it needs you.' };
    const { ring } = this.o;
    if (ring) return Promise.resolve().then(() => ring(n, endpoint));
    return pushToOne(endpoint, n, { ...this.o.push, origin: this.o.origin });
  }

  private schedule() {
    clearTimeout(this.timer);
    const now = this.now();
    const next = this.cards
      .filter((c) => c.ring !== undefined && c.ring > now && c.until > now && this.rung.get(c.name) !== c.ring)
      .reduce((soonest, c) => Math.min(soonest, c.ring as number), Number.POSITIVE_INFINITY);
    if (next === Number.POSITIVE_INFINITY) return;
    this.timer = setTimeout(() => this.ringSoon(), Math.min(next - now, MAX_TIMER_MS));
    this.timer.unref();
  }

  /** Ends the timer and every wait, as the server closes. */
  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
    for (const w of [...this.waiters]) w.done([]);
  }
}

/** The routes, by who may use them. Anything else under the doorbell's paths is not found. */
const MAC_ROUTES = new Set(['PUT /api/doorbell/cards', 'GET /api/doorbell/answers', 'GET /api/doorbell/keys']);
const PHONE_ROUTES = new Set([
  'GET /api/doorbell/cards',
  'POST /api/doorbell/answer',
  'GET /api/push/key',
  'POST /api/push/subscribe',
  'POST /api/push/unsubscribe',
]);

/**
 * Serves /api/doorbell/* and /api/push/*. True when the request was one of them and has been answered. Who may ask is
 * checked before a body is read, and again after.
 */
export async function handleDoorbell(req: IncomingMessage, res: ServerResponse, bell: Doorbell): Promise<boolean> {
  const url = req.url ?? '';
  const path = url.split('?')[0];
  if (!path.startsWith('/api/doorbell/') && !path.startsWith('/api/push/')) return false;
  const route = `${req.method} ${path}`;
  const mac = MAC_ROUTES.has(route);
  if (!mac && !PHONE_ROUTES.has(route)) return answer(res, 404, { error: 'No such route.' });
  const refusal = mac ? macRefusal(req, bell) : phoneRefusal(req, bell);
  if (refusal) return answer(res, refusal.status, { error: refusal.error });
  const query = new URL(url, 'http://quail').searchParams;
  switch (route) {
    case 'PUT /api/doorbell/cards':
      return putCards(req, res, bell);
    case 'GET /api/doorbell/answers':
      return getAnswers(res, bell, query);
    case 'GET /api/doorbell/keys':
      return answer(res, 200, { keys: passkeysForTheMac() });
    case 'GET /api/doorbell/cards':
      return answer(res, 200, { cards: bell.shown(), ...bell.lastHeard(), now: bell.now() });
    case 'POST /api/doorbell/answer':
      return postAnswer(req, res, bell);
    case 'GET /api/push/key':
      return answer(res, 200, { key: vapidKey(bell.now()).publicKey });
    default:
      return pushRoute(req, res, bell, route);
  }
}

type Refusal = { status: number; error: string } | undefined;

/**
 * Why a request on the Mac's routes is refused. Only the Mac's device token is taken, from a program: a request that
 * carries a cookie or an Origin is a browser's, and refused whatever else it carries.
 */
function macRefusal(req: IncomingMessage, bell: Doorbell): Refusal {
  if (req.headers.origin !== undefined || req.headers.cookie !== undefined) {
    return { status: 403, error: 'Only the Mac uses this, with its token from quail remote login.' };
  }
  const who = principalOf(req, { now: () => bell.now() });
  if (who?.via !== 'token') return { status: 401, error: 'Not signed in. Run quail remote login again.' };
  return undefined;
}

/** Why a request on the phone's routes is refused: it needs a passkey sign-in, and a POST the page's own Origin. */
function phoneRefusal(req: IncomingMessage, bell: Doorbell): Refusal {
  const origin = req.headers.origin;
  const sameSite = req.method === 'GET' ? origin === undefined || origin === bell.o.origin : origin === bell.o.origin;
  if (!sameSite) return { status: 403, error: 'This request came from another site.' };
  if (!passkeyPrincipal(req, { now: () => bell.now() })) {
    return { status: 401, error: 'Sign in with your passkey to see what waits for you.' };
  }
  return undefined;
}

/** A body as read: a JSON object, or why there is none. */
type Body = { json: Record<string, unknown> } | { refused: 'tooBig' | 'notJson' };

/** What is read of a body past its limit before the connection is cut, so a client that sends too much hears why. */
const DRAIN_BYTES = 2 * 1024 * 1024;

/**
 * The body as a JSON object. One over `maxBytes` is read on, and thrown away, up to DRAIN_BYTES, so that the answer
 * that refuses it reaches the client; past that the connection is cut. One cut off, not JSON or not an object is
 * `notJson`. It never rejects.
 */
async function readBody(req: IncomingMessage, maxBytes: number): Promise<Body> {
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of req) {
      size += (chunk as Buffer).length;
      if (size > DRAIN_BYTES) return { refused: 'tooBig' };
      if (size <= maxBytes) chunks.push(chunk as Buffer);
    }
  } catch {
    return { refused: 'notJson' };
  }
  if (size > maxBytes) return { refused: 'tooBig' };
  const text = Buffer.concat(chunks).toString('utf8');
  try {
    const json = text.trim() === '' ? {} : JSON.parse(text);
    return typeof json === 'object' && json !== null && !Array.isArray(json) ? { json } : { refused: 'notJson' };
  } catch {
    return { refused: 'notJson' };
  }
}

/** The body, once the sender is asked again: the sign-in may have ended while it was arriving. */
async function bodyOf(req: IncomingMessage, bell: Doorbell, maxBytes: number, mac: boolean) {
  const body = await readBody(req, maxBytes);
  const refusal = mac ? macRefusal(req, bell) : phoneRefusal(req, bell);
  return { body, refusal };
}

async function putCards(req: IncomingMessage, res: ServerResponse, bell: Doorbell): Promise<true> {
  const { body, refusal } = await bodyOf(req, bell, MAX_CARDS_BYTES, true);
  if (refusal) return answer(res, refusal.status, { error: refusal.error });
  if ('refused' in body) {
    return body.refused === 'tooBig'
      ? answer(res, 413, { error: 'The list is over 200 KB.' })
      : answer(res, 400, { error: 'The list is not JSON.' });
  }
  const parsed = cardsSchema.safeParse(body.json);
  if (!parsed.success) return answer(res, 400, { error: 'That list is not in the shape quail sends.' });
  if (parsed.data.cards.length > MAX_CARDS) {
    return answer(res, 413, { error: `The list holds more than ${MAX_CARDS} cards.` });
  }
  bell.put(parsed.data.cards as Posted[]);
  return answer(res, 200, { taken: parsed.data.cards.length, phones: phonesReached(bell.now()) });
}

async function getAnswers(res: ServerResponse, bell: Doorbell, query: URLSearchParams): Promise<true> {
  const raw = query.get('after') ?? '';
  const after = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(after)) {
    return answer(res, 400, { error: 'Say after which answer: ?after=<n>, 0 for all.' });
  }
  const gone = new AbortController();
  res.on('close', () => gone.abort());
  const answers = await bell.answersAfter(after, gone.signal);
  if (res.destroyed) return true;
  return answer(res, 200, { answers, next: answers.at(-1)?.n ?? after, phones: phonesReached(bell.now()) });
}

async function postAnswer(req: IncomingMessage, res: ServerResponse, bell: Doorbell): Promise<true> {
  const { body, refusal } = await bodyOf(req, bell, MAX_ANSWER_BYTES, false);
  if (refusal) return answer(res, refusal.status, { error: refusal.error });
  const parsed = 'json' in body ? answerSchema.safeParse(body.json) : undefined;
  if (!parsed?.success) return answer(res, 400, { error: 'That answer is not one quail takes. Reload the page.' });
  const a = parsed.data as PhoneAnswer;
  if (a.say !== 'pause') {
    const card = bell.card(a.name);
    if (!card) return answer(res, 404, { error: 'That card is gone. Reload the page.' });
    if (!ANSWERS_TO[a.say].includes(card.what)) {
      return answer(res, 409, { error: 'That card does not take this answer. Reload the page.' });
    }
  }
  const taken = await bell.give(a);
  return answer(res, taken ? 200 : 202, { text: taken ? MAC_HAS_IT : MAC_ASLEEP });
}

async function pushRoute(req: IncomingMessage, res: ServerResponse, bell: Doorbell, route: string): Promise<true> {
  const { body, refusal } = await bodyOf(req, bell, 4096, false);
  if (refusal) return answer(res, refusal.status, { error: refusal.error });
  if (!('json' in body)) return answer(res, 400, { error: 'The request body is not JSON, or is too big.' });
  if (route === 'POST /api/push/unsubscribe') {
    unsubscribe(body.json.endpoint);
    return answer(res, 200, { off: true });
  }
  const why = subscribe(body.json.subscription, signInOf(req), bell.now());
  if (why) return answer(res, 400, { error: why });
  const endpoint = (body.json.subscription as { endpoint: string }).endpoint;
  const reached = await bell.welcome(endpoint).catch(() => false);
  return answer(res, 200, { on: true, reached: reached === true });
}

/**
 * The owner's passkeys as the Mac checks a yes against them: id, public key (COSE, base64url) and the device each was
 * made on. The Mac believes one only once the owner said so there (phone_keys); this list alone allows nothing.
 */
function passkeysForTheMac() {
  return listPasskeys().flatMap(({ id, device, created }) => {
    const key = passkeyById(id);
    return key ? [{ id, publicKey: Buffer.from(key.publicKey).toString('base64url'), device, created }] : [];
  });
}
