import { createHash, randomBytes } from 'node:crypto';
import { verifyAuthenticationResponse } from '@simplewebauthn/server';
import type { Desk, Told } from '../autonomy/desk';
import { quietEnds } from '../autonomy/quiet';
import type { Config } from '../config';
import { storedKey } from '../config/credentials';
import type { Presence } from '../keeper/types';
import { putStateRow, stateRows } from '../store/assistant';
import { getDb } from '../store/db';
import { inOneLine } from '../util/text';
import { type Doorbell, type PhoneAnswer, type Posted, signedText } from './types';

/**
 * The Mac's side of the doorbell (core 12.6): it puts the list of what waits for the owner on their own quail web, and
 * takes the phone's answers back to the desk. Security-sensitive, and it fails closed. The server shows and rings, and
 * nothing it sends is believed: a yes or a reply counts only when a passkey the owner believes on this Mac (phone_keys)
 * signed that very card, that posting of it and that answer, with Face ID or a code, at the address in memory.remote.
 * Each posting's nonce is good once. Whatever can't be checked is refused. No, Stop, Put away and Pause can only make
 * quail quieter, so the sign-in to the server is enough for them, and a Stop never undoes what was done.
 */

/** The credentials.json entry that holds this Mac's device token (src/memory/sync.ts: REMOTE_KEY). */
const REMOTE_KEY = 'quail-remote';
/** The row of `assistant_state` that says which of the server's answers this Mac has had, so none is done twice. */
const AFTER_ROW = 'doorbell.after';
/** The server answered this recently: Doorbell.reaches. */
const HEARD_MS = 2 * 60_000;
/** A phone that took a push this recently can be rung. The server counts so too (src/web/push.ts: REACHED_MS). */
const REACHED_MS = 14 * 24 * 60 * 60_000;
/** How often it looks at the switch and at where the owner is, and sends again what didn't go through. */
const TICK_MS = 15_000;
/** The whole list goes again this often, for a server that restarted and lost it: sending it twice changes nothing. */
const REFRESH_MS = 5 * 60_000;
/** The waits after a request that failed, one after the other; the last one stays. */
const RETRY_MS: readonly number[] = [1_000, 5_000, 30_000, 60_000];
/** A list is put within this; the server holds a request for answers 25 s, so that one gets more. */
const PUT_MS = 10_000;
const ANSWERS_MS = 40_000;

/** What the owner is told when the phone is switched on without quail on the web. */
export const SIGN_IN_FIRST = 'Sign in to quail on the web first: quail remote login.';
/** When memory.remote is no address a passkey can sign for, so no yes from the phone could be checked. */
export const NOT_HTTPS =
  'memory.remote must be an https address, such as https://quail.fly, for a passkey to sign there.';

/** One of the owner's passkeys as quail web lists it (GET /api/doorbell/keys): the public key is COSE, base64url. */
export interface ServerPasskey {
  id: string;
  publicKey: string;
  device: string;
  created: number;
}

/** A passkey whose yes this Mac believes: a row of phone_keys. */
export interface PhoneKey {
  id: string;
  publicKey: Uint8Array;
  device: string;
  made: number;
}

/** The passkeys this Mac believes. One that can't be read is left out: nothing it signs counts. */
export function believedKeys(): PhoneKey[] {
  return getDb()
    .prepare('SELECT id, public_key, device, made FROM phone_keys ORDER BY made')
    .all()
    .flatMap(({ id, public_key, device, made }) =>
      typeof id === 'string' &&
      public_key instanceof Uint8Array &&
      typeof device === 'string' &&
      typeof made === 'number'
        ? [{ id, publicKey: public_key, device, made }]
        : [],
    );
}

/** The address of the owner's quail web, without a slash at its end; undefined when there is none. */
const remoteOf = (c: Config): string | undefined => c.memory.remote.trim().replace(/\/+$/, '') || undefined;

/**
 * The origin a page of `remote` signs with, and the id of its passkeys: its host. Undefined when it isn't https, but
 * for quail web tried on this Mac (`quail web --origin http://localhost:4318`), where browsers allow passkeys too.
 */
function originOf(remote: string): { origin: string; rpId: string } | undefined {
  try {
    const url = new URL(remote);
    const isHere = url.protocol === 'http:' && url.hostname === 'localhost';
    return url.protocol === 'https:' || isHere ? { origin: url.origin, rpId: url.hostname } : undefined;
  } catch {
    return undefined;
  }
}

const isPasskey = (k: unknown): k is ServerPasskey => {
  const p = k as Partial<ServerPasskey> | null;
  return (
    typeof p?.id === 'string' &&
    /^[\w-]{1,1400}$/.test(p.id) &&
    typeof p.publicKey === 'string' &&
    /^[\w-]{1,2000}$/.test(p.publicKey) &&
    typeof p.device === 'string' &&
    typeof p.created === 'number' &&
    Number.isFinite(p.created)
  );
};

/**
 * The owner's passkeys on their quail web, for them to say at the Mac which ones to believe (`quail assistant phone`).
 * The list alone allows nothing. `problem`: why there is none, ready to show.
 */
export async function serverPasskeys(
  config: Config,
  o: { fetch?: typeof fetch } = {},
): Promise<{ keys: ServerPasskey[] } | { problem: string }> {
  const remote = remoteOf(config);
  const token = storedKey(REMOTE_KEY);
  if (!remote || !token) return { problem: SIGN_IN_FIRST };
  try {
    const res = await (o.fetch ?? fetch)(`${remote}/api/doorbell/keys`, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(PUT_MS),
    });
    if (res.status === 401) return { problem: `This Mac is signed out of ${remote}. Run quail remote login again.` };
    if (!res.ok) return { problem: `${remote} answered ${res.status}. Update quail web and try again.` };
    const keys = ((await res.json()) as { keys?: unknown }).keys;
    return Array.isArray(keys) ? { keys: keys.filter(isPasskey) } : { problem: `${remote} sent no list of passkeys.` };
  } catch {
    return { problem: `${remote} could not be reached. Try again when this Mac is online.` };
  }
}

/** The longest name of a device that is kept or shown: the server's words, so they stay short. */
const LONGEST_DEVICE = 100;

/**
 * A device's name as the server gave it, in one line with its controls written out, as the desk keeps it: the owner is
 * asked about exactly what is then believed.
 */
export const deviceName = (device: string): string => inOneLine(device).trim().slice(0, LONGEST_DEVICE) || 'A device';

/** The text of a passkey, as the owner is asked about it: "iPhone, made on 12 December 2026". */
export const passkeySaid = (k: Pick<ServerPasskey, 'device' | 'created'>, day: (ms: number) => string): string =>
  `${deviceName(k.device)}, made on ${day(k.created)}`;

const sha256url = (text: string): string => createHash('sha256').update(text).digest('base64url');

/**
 * Whether a passkey this Mac believes signed `text`, with the owner shown to be there (Face ID, a code), on a page of
 * `at`. Anything it can't read, or that the library doesn't verify, is no.
 */
export async function isSignedBy(
  signed: unknown,
  text: string,
  at: { origin: string; rpId: string },
): Promise<boolean> {
  const response = signed as { id?: unknown; rawId?: unknown; type?: unknown; response?: unknown } | null;
  if (typeof response !== 'object' || response === null || typeof response.id !== 'string') return false;
  if (response.rawId !== undefined && response.rawId !== response.id) return false;
  const key = believedKeys().find((k) => k.id === response.id);
  if (!key) return false;
  try {
    // Synced passkeys count 0 each time, so the counter is no check here: the nonce, good once, is what stops a replay.
    const { verified } = await verifyAuthenticationResponse({
      response: response as never,
      expectedChallenge: sha256url(text),
      expectedOrigin: at.origin,
      expectedRPID: at.rpId,
      expectedType: 'webauthn.get',
      credential: { id: key.id, publicKey: key.publicKey as never, counter: 0 },
      requireUserVerification: true,
    });
    // Looked up again: the owner may have stopped believing it while the signature was checked.
    return verified && believedKeys().some((k) => k.id === key.id);
  } catch {
    return false;
  }
}

/**
 * When each card rings, by name: none while the owner is at the Mac, whose own notification is enough, or while nobody
 * can say where they are (`quail keep`). Away, locked or asleep, a card rings now, or as the quiet hours end. A card
 * keeps the time it got while the owner stays away, so a list sent again rings nothing twice.
 */
export function ringsFor(
  cards: readonly Pick<Posted, 'name' | 'what'>[],
  was: ReadonlyMap<string, number>,
  o: { presence: Presence | undefined; now: number; quietUntil: number },
): Map<string, number> {
  const state = o.presence?.state;
  if (state !== 'away' && state !== 'locked') return new Map();
  return new Map(
    cards
      .filter(({ what }) => what !== 'told')
      .map(({ name }) => [name, was.get(name) ?? Math.max(o.now, o.quietUntil)]),
  );
}

/** A phone as the server lists it: the passkey of the sign-in that subscribed it (null: not recorded), and when. */
interface PhoneSeen {
  passkey: string | null;
  reached: number;
}

const phonesIn = (body: unknown): PhoneSeen[] | undefined => {
  const phones = (body as { phones?: unknown } | null)?.phones;
  if (!Array.isArray(phones)) return undefined;
  return phones.flatMap((p) => {
    const { passkey, reached } = (p ?? {}) as Partial<PhoneSeen>;
    return (typeof passkey === 'string' || passkey === null) && typeof reached === 'number'
      ? [{ passkey, reached }]
      : [];
  });
};

/** An answer as the server hands it on: numbered, with the phone's answer in it, which is not judged yet. */
interface Handed {
  n: number;
  answer: unknown;
}

/** What else the Mac's doorbell is given. The tests give a fake clock, timers and the passkeys' origin. */
export interface MacDoorbellOptions {
  /** The settings as config.toml has them now. Default: `config`. */
  settings?: () => Config;
  /** Where the owner is (KeeperParts.presence). Undefined: nobody can say, and nothing rings. */
  presence?: () => Presence | undefined;
  now?: () => number;
  log?: (line: string) => void;
  /** The row a card stands for: its effect, by digest, or its question. Default: looked up in the database. */
  rowOf?: (card: Posted) => number | undefined;
  /** The page's origin for a passkey's signature. Default: that of memory.remote. Only the tests give another. */
  origin?: { origin: string; rpId: string };
  fetch?: typeof fetch;
  tickMs?: number;
  retryMs?: readonly number[];
}

/** The doorbell the app makes. `look()`: where the owner is, or the switch, may have changed. */
export interface MacDoorbell extends Doorbell {
  look(): void;
}

/**
 * A Stop finds what is held, or what was stopped or ran out, for the desk to say so. Not what went out: there the desk's
 * Stop would be an Undo, which nobody pressed.
 */
const STOPPABLE = "('held', 'stopped', 'expired')";

/**
 * The effect a card is, by its digest, or the question it is. A card that waits only while it still waits: one answered
 * meanwhile is no card any more.
 */
export function rowInDatabase(card: Pick<Posted, 'name' | 'what'>): number | undefined {
  if (card.what === 'question') {
    const id = /^question:(\d+)$/.exec(card.name)?.[1];
    return id === undefined ? undefined : Number(id);
  }
  const states = card.what === 'held' ? `AND state IN ${STOPPABLE}` : "AND state = 'waiting'";
  const row = getDb()
    .prepare(`SELECT id FROM effects WHERE digest = ? ${states} ORDER BY id DESC LIMIT 1`)
    .get(card.name);
  return typeof row?.id === 'number' ? row.id : undefined;
}

const newNonce = (): string => randomBytes(24).toString('base64url');

/** The card as it is shown, without what the doorbell adds: the same text means the same card, and keeps its nonce. */
const shownAs = ({ nonce: _n, ring: _r, ...card }: Posted): string => JSON.stringify(card);

class MacSide implements MacDoorbell {
  /** The list as the keeper gave it last. */
  private given: readonly Posted[] = [];
  /** The list with nonces and rings, as it was put last or is being put. */
  private sent: Posted[] = [];
  private sentText?: string;
  /** The server has `sent`. */
  private isTaken = false;
  /** The nonce of each card, by what it shows: a card that changed gets a new one. Spent ones are gone. */
  private nonces = new Map<string, string>();
  private readonly spent = new Set<string>();
  private rings = new Map<string, number>();
  private heard = Number.NEGATIVE_INFINITY;
  private lastPut = Number.NEGATIVE_INFINITY;
  private phones: PhoneSeen[] = [];
  private putting?: Promise<void>;
  private putFails = 0;
  private notBefore = Number.NEGATIVE_INFINITY;
  private polling?: AbortController;
  private ticker?: NodeJS.Timeout;
  /** The answers are done one after the other, beside the request for the next ones. */
  private work: Promise<void> = Promise.resolve();
  private isStopped = false;
  /** What was logged last of why the phone gets nothing, so it is said once. */
  private saidWhy?: string;
  /** Goes up with each list the keeper gives: one that came while the last was being put isn't on the server yet. */
  private givenCount = 0;
  private wasOn = false;

  constructor(
    private readonly config: Config,
    private readonly desk: Pick<Desk, 'answer' | 'reply' | 'takeBack' | 'pause'>,
    private readonly o: MacDoorbellOptions,
  ) {
    this.ticker = setInterval(() => this.look(), o.tickMs ?? TICK_MS);
    this.ticker.unref();
    queueMicrotask(() => this.look());
  }

  private now = (): number => this.o.now?.() ?? Date.now();
  private settings = (): Config => this.o.settings?.() ?? this.config;
  private log = (line: string): void => (this.o.log ?? ((l) => void process.stderr.write(`${l}\n`)))(line);

  /**
   * Where it goes, while the phone is switched on, this Mac is signed in and a passkey's signature can be checked for
   * that address; else undefined, and why is logged once.
   */
  private server(): { remote: string; token: string } | undefined {
    const s = this.settings();
    if (!s.assistant.phone) return undefined;
    const remote = remoteOf(s);
    const token = storedKey(REMOTE_KEY);
    const why = !remote || !token ? SIGN_IN_FIRST : !this.at(remote) ? NOT_HTTPS : undefined;
    if (why === undefined) return { remote: remote as string, token: token as string };
    if (this.saidWhy !== why) this.log(`The phone gets nothing: ${why}`);
    this.saidWhy = why;
    return undefined;
  }

  /** The origin a passkey signs with for `remote`, and its host. */
  private at(remote: string): { origin: string; rpId: string } | undefined {
    return this.o.origin ?? originOf(remote);
  }

  get reaches(): boolean {
    const now = this.now();
    if (!this.isTaken || now - this.heard > HEARD_MS || !this.server()) return false;
    const believed = new Set(believedKeys().map(({ id }) => id));
    return this.phones.some((p) => p.passkey !== null && believed.has(p.passkey) && now - p.reached <= REACHED_MS);
  }

  post(cards: readonly Posted[]): void {
    this.given = cards;
    this.givenCount++;
    this.send();
  }

  look(): void {
    if (this.isStopped) return;
    const on = this.server() !== undefined;
    if (on) this.saidWhy = undefined;
    if (on && !this.polling) this.poll();
    if (!on) this.polling?.abort();
    if (this.wasOn && !on) this.isTaken = false;
    this.wasOn = on;
    this.send();
  }

  async stop(): Promise<void> {
    this.isStopped = true;
    clearInterval(this.ticker);
    this.polling?.abort();
    await Promise.allSettled([this.putting, this.work]);
  }

  /** The list as the server should have it now: a nonce for each card that takes a signed answer, and the rings. */
  private listNow(): Posted[] {
    const now = this.now();
    const presence = this.o.presence?.();
    const quietUntil = quietEnds(this.settings(), now);
    this.rings = ringsFor(this.given, this.rings, { presence, now, quietUntil });
    const nonces = new Map<string, string>();
    const list = this.given.map((card) => {
      const ring = this.rings.get(card.name);
      const takesSigned = card.what === 'waiting' || card.what === 'question';
      const shown = shownAs(card);
      const nonce = takesSigned ? (this.nonces.get(shown) ?? newNonce()) : undefined;
      if (nonce) nonces.set(shown, nonce);
      const { nonce: _n, ring: _r, ...rest } = card;
      return { ...rest, ...(nonce && { nonce }), ...(ring !== undefined && ring < card.until && { ring }) };
    });
    this.nonces = nonces;
    return list;
  }

  /** Puts the list, when it changed or wasn't taken, one request at a time. */
  private send(): void {
    if (this.isStopped || this.putting) return;
    const server = this.server();
    const list = server ? this.listNow() : [];
    const text = JSON.stringify(list);
    const now = this.now();
    // Switched off: the phone is given an empty list once, so it shows nothing old.
    if (!server && (this.sentText === undefined || this.sentText === '[]')) return;
    const isSame = text === this.sentText && this.isTaken && now - this.lastPut < REFRESH_MS;
    if (isSame || now < this.notBefore) return;
    this.sent = list;
    this.sentText = text;
    this.isTaken = false;
    const where = server ?? this.lastServer;
    if (!where) return;
    const given = this.givenCount;
    this.putting = this.put(where, list, text, given).finally(() => {
      this.putting = undefined;
      // A list given meanwhile goes now: send() does nothing when the server has the latest.
      this.send();
    });
  }

  /** Where the list went last, so that switching the phone off can still empty it there. */
  private lastServer?: { remote: string; token: string };

  private async put(where: { remote: string; token: string }, list: Posted[], text: string, given: number) {
    this.lastServer = where;
    try {
      const res = await (this.o.fetch ?? fetch)(`${where.remote}/api/doorbell/cards`, {
        method: 'PUT',
        headers: { authorization: `Bearer ${where.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ cards: list }),
        signal: AbortSignal.timeout(PUT_MS),
      });
      if (!res.ok) throw new Error(putRefused(res.status, where.remote));
      const body = (await res.json()) as unknown;
      this.heard = this.lastPut = this.now();
      this.phones = phonesIn(body) ?? [];
      this.isTaken = this.sentText === text && this.givenCount === given;
      this.putFails = 0;
      if (!list.length && !this.server()) this.lastServer = undefined;
    } catch (e) {
      this.notBefore = this.now() + this.retryAfter(this.putFails++);
      if (this.putFails === 1) this.log(`The phone's list didn't go: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  private retryAfter(fails: number): number {
    const waits = this.o.retryMs ?? RETRY_MS;
    return waits[Math.min(fails, waits.length - 1)];
  }

  /** Asks for the phone's answers for as long as the phone is on: the server holds each request until one comes. */
  private poll(): void {
    const stop = new AbortController();
    this.polling = stop;
    void (async () => {
      let fails = 0;
      while (!stop.signal.aborted && !this.isStopped) {
        const server = this.server();
        if (!server) break;
        const ok = await this.fetchAnswers(server, stop.signal);
        if (ok) fails = 0;
        else {
          // The server may have restarted and lost the list: it goes again.
          this.isTaken = false;
          await sleep(this.retryAfter(fails++), stop.signal);
        }
      }
      if (this.polling === stop) this.polling = undefined;
    })();
  }

  private async fetchAnswers(where: { remote: string; token: string }, signal: AbortSignal): Promise<boolean> {
    const after = this.after(where.remote);
    try {
      const res = await (this.o.fetch ?? fetch)(`${where.remote}/api/doorbell/answers?after=${after}`, {
        headers: { authorization: `Bearer ${where.token}` },
        signal: AbortSignal.any([signal, AbortSignal.timeout(ANSWERS_MS)]),
      });
      if (!res.ok) throw new Error(putRefused(res.status, where.remote));
      const body = (await res.json()) as { answers?: unknown; next?: unknown };
      this.heard = this.now();
      this.phones = phonesIn(body) ?? this.phones;
      const answers = Array.isArray(body.answers) ? (body.answers as Handed[]) : [];
      const next = answers.reduce((n, a) => (Number.isSafeInteger(a?.n) && a.n > n ? a.n : n), after);
      for (const a of answers) if (Number.isSafeInteger(a?.n) && a.n > after) this.queue(a.answer);
      if (next !== after) putStateRow(AFTER_ROW, JSON.stringify({ remote: where.remote, after: next }), this.now());
      if (!this.isTaken) this.send();
      return true;
    } catch (e) {
      if (!signal.aborted) this.log(`The phone's answers didn't come: ${e instanceof Error ? e.message : String(e)}`);
      return false;
    }
  }

  /** Which answers of this server were had. A server at another address starts again from none. */
  private after(remote: string): number {
    try {
      const saved = JSON.parse(stateRows([AFTER_ROW]).get(AFTER_ROW)?.value ?? '{}') as {
        remote?: unknown;
        after?: unknown;
      };
      return saved.remote === remote && Number.isSafeInteger(saved.after) ? (saved.after as number) : 0;
    } catch {
      return 0;
    }
  }

  private queue(answer: unknown): void {
    this.work = this.work.then(() =>
      this.handle(answer).then(
        (said) => this.log(`The phone: ${said}`),
        (e) => this.log(`The phone's answer was not done: ${e instanceof Error ? e.message : String(e)}`),
      ),
    );
  }

  /** Does what one answer says, or refuses it, and says which. */
  private async handle(raw: unknown): Promise<string> {
    // Quail is quitting: the database is about to close, and nothing new begins.
    if (this.isStopped) return 'refused: quail is quitting. Answer it again once it is open.';
    const a = raw as PhoneAnswer | null;
    if (typeof a !== 'object' || a === null) return REFUSED;
    if (a.say === 'pause') return told(this.desk.pause({}));
    if (typeof a.name !== 'string') return REFUSED;
    // Only a card of the list this Mac put last: one it took back, or the server made up, is nobody's.
    const card = this.sent.find((c) => c.name === a.name);
    if (!card) return `refused: the Mac no longer has that card.`;
    switch (a.say) {
      case 'no':
        return card.what === 'waiting' ? this.turnDown(card) : `put away on the phone: ${card.what}.`;
      case 'stop':
        return card.what === 'held' ? this.stopIt(card) : REFUSED;
      case 'yes':
        return card.what === 'waiting' ? this.signedYes(card, a.signed) : REFUSED;
      case 'reply':
        return card.what === 'question' && typeof a.text === 'string'
          ? this.signedReply(card, a.text, a.signed)
          : REFUSED;
      default:
        return REFUSED;
    }
  }

  private async turnDown(card: Posted): Promise<string> {
    const id = this.rowOf(card);
    if (id === undefined) return "refused: quail can't find that any more.";
    return told(await this.desk.answer(id, card.name, { answer: 'no' }, 'phone'));
  }

  private async stopIt(card: Posted): Promise<string> {
    const id = this.rowOf(card);
    if (id === undefined) return "not done: it had already gone out, or quail can't find it any more.";
    return told(await this.desk.takeBack(id, 'phone'));
  }

  private async signedYes(card: Posted, signed: unknown): Promise<string> {
    if (!(await this.isTheOwners(card, signed, signedText(card, 'yes')))) return REFUSED_SIGNATURE;
    const id = this.rowOf(card);
    if (id === undefined) return "refused: quail can't find that any more.";
    return told(await this.desk.answer(id, card.name, { answer: 'yes', ...(card.why && { why: card.why }) }, 'phone'));
  }

  private async signedReply(card: Posted, text: string, signed: unknown): Promise<string> {
    if (!(await this.isTheOwners(card, signed, signedText(card, 'reply', text)))) return REFUSED_SIGNATURE;
    const id = this.rowOf(card);
    if (id === undefined) return "refused: quail can't find that any more.";
    return told(this.desk.reply(id, text, 'phone'));
  }

  /**
   * Whether the owner signed `text` for this posting of this card, and its nonce is unspent. A nonce that signed once is
   * spent, whatever the desk makes of the answer, and the card goes again with a new one.
   */
  private async isTheOwners(card: Posted, signed: unknown, text: string): Promise<boolean> {
    const { nonce } = card;
    if (!nonce || this.spent.has(nonce)) return false;
    const at = this.at(remoteOf(this.settings()) ?? '');
    if (!at || !(await isSignedBy(signed, text, at))) return false;
    // Checked again after the wait: a second copy of the answer may have been checked meanwhile.
    if (this.spent.has(nonce) || !this.sent.some((c) => c.nonce === nonce && c.name === card.name)) return false;
    this.spent.add(nonce);
    for (const [shown, n] of this.nonces) if (n === nonce) this.nonces.delete(shown);
    this.isTaken = false;
    this.send();
    return true;
  }

  private rowOf(card: Posted): number | undefined {
    return (this.o.rowOf ?? rowInDatabase)(card);
  }
}

const REFUSED = 'refused: that answer is not one this card takes.';
const REFUSED_SIGNATURE = 'refused: no passkey this Mac believes signed that answer for this card.';

const told = (t: Told): string => (t.ok ? t.text : `not done: ${t.text}`);

function putRefused(status: number, remote: string): string {
  if (status === 401) return `this Mac is signed out of ${remote}. Run quail remote login again.`;
  return `${remote} answered ${status}.`;
}

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });

/**
 * The Mac's doorbell. It does nothing while assistant.phone is off or the Mac isn't signed in to quail web, and follows
 * both as they change. `desk` is where an answer goes, as the owner's on the surface `phone`.
 */
export function macDoorbell(
  config: Config,
  desk: Pick<Desk, 'answer' | 'reply' | 'takeBack' | 'pause'>,
  o: MacDoorbellOptions = {},
): MacDoorbell {
  return new MacSide(config, desk, o);
}
