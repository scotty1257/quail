import type { RequestOutcome } from './protocol/results';

/**
 * How many requests that change a conversation the hub keeps the reply to (request.outcome), in every conversation
 * together: enough that a busy day on one device pushes out nothing a phone that slept through it will ask about. A
 * reply pushed out reads as a message that never came, and is sent twice.
 */
export const MAX_REQUESTS = 4096;

/**
 * The most those replies may hold together, in characters of their JSON. A message taken back brings its pictures, up
 * to a megabyte a reply, and the server on Fly has 2 GB for everything.
 */
export const MAX_REPLY_CHARS = 8 * 1024 * 1024;

/** A reply over this holds pictures. Those go before the rest, which are about a hundred characters each. */
const LARGE_REPLY_CHARS = 16 * 1024;

/** How many requests a client was told never came are remembered, so none of them runs when it does. */
const MAX_GIVEN_BACK = 256;

/** A request that changes a conversation, kept so a client that lost its connection can learn the reply. */
export interface Asked {
  readonly sessionId: string;
  /** Settles once the host has replied. */
  served: Promise<void>;
  /** The host is still at work on it: it must not be forgotten, or its client would be told that it never came. */
  running: boolean;
  reply?: RequestOutcome;
  /** The size of `reply`, against MAX_REPLY_CHARS. */
  chars: number;
  /**
   * Its work was for the page that asked: a copy to its clipboard, a file to save, a pane to open. The hub sends that
   * once and keeps it nowhere, just ahead of the reply, so a page that lost the reply is taken to have lost both. This
   * is what such a page is told (whenLost): that the command ran would be true, and would hide that nothing was copied.
   */
  toldIfLost?: string;
}

/**
 * What a page is told when it lost what a command did on it. Most are run again. The copy that /fork made is saved,
 * though, and running it again would make another: that page is told where the copy is.
 */
export function whenLost(did: { effect: string; surface?: string }): string {
  if (did.effect === 'open' && did.surface === 'conversation')
    return 'The connection dropped before this page could open the copy. It is saved, on the Conversations page.';
  return 'The connection dropped before this page got the result. Run the command again.';
}

/**
 * Where the requests for no conversation are kept, by the sign-in that made them: a delete, whose conversations are
 * gone, an undo in the memories, and what the desktop app alone may do. Another browser may not learn what waited in
 * the one, or what the other undid, and none may ask about the app's.
 */
export const madeUnder = ({ operator, signIn }: { operator: boolean; signIn: string }) =>
  operator ? 'made in the app' : `made under ${signIn}`;

/** The place of an id in a conversation: a client may only speak of requests in one it follows. */
const placeOf = (sessionId: string, requestId: string) => `${sessionId}\n${requestId}`;

/**
 * What became of the requests that must not be made twice (ONCE_METHODS), by the id the client gave each. Once the
 * replies hold too much the oldest with pictures go first, and once there are too many the oldest go; a request still
 * running is never let go.
 */
export class RequestMemory {
  private readonly asked = new Map<string, Asked>();
  private readonly givenBack = new Set<string>();

  /** Keeps a place for the reply to a request the host is about to serve. */
  remember(sessionId: string, requestId: string): Asked {
    const asked: Asked = { sessionId, served: Promise.resolve(), running: true, chars: 0 };
    const place = placeOf(sessionId, requestId);
    // Out first, so an id used again counts as the newest.
    this.asked.delete(place);
    this.asked.set(place, asked);
    this.trim();
    return asked;
  }

  /** The request that came under this id before, when it is still remembered. */
  known(sessionId: string, requestId: string): Asked | undefined {
    return this.asked.get(placeOf(sessionId, requestId));
  }

  /** Follows the host at work on a request until it is done with it. */
  async serve(asked: Asked, served: Promise<void>): Promise<void> {
    asked.served = served;
    try {
      await served;
    } finally {
      asked.running = false;
      this.trim();
    }
  }

  answered(asked: Asked, reply: RequestOutcome): void {
    asked.reply = reply;
    asked.chars = JSON.stringify(reply).length;
    this.trim();
  }

  /**
   * The reply to an earlier request in this conversation, waited for while the host is at work on it. For one that is
   * not remembered, `waiting` says what a message that still waits was answered with: the engine that took the request
   * may have stopped since. Null when none is known: the client then takes it for one that never came and may make it
   * again, so it is refused from here on. Its bytes can still be on their way, on a socket the server has not seen the
   * end of.
   */
  async outcome(
    sessionId: string,
    requestId: string,
    waiting: () => RequestOutcome | undefined = () => undefined,
  ): Promise<RequestOutcome | null> {
    const place = placeOf(sessionId, requestId);
    const asked = this.known(sessionId, requestId);
    if (asked) {
      await asked.served;
      const { reply, toldIfLost } = asked;
      if (reply?.ok && toldIfLost) return { ok: false, error: { code: 'unavailable', message: toldIfLost } };
      if (reply) return reply;
    }
    const told = waiting();
    if (told) return told;
    this.givenBack.add(place);
    const [oldest] = this.givenBack;
    if (this.givenBack.size > MAX_GIVEN_BACK) this.givenBack.delete(oldest);
    return null;
  }

  /** Whether a client was told that this request never came. */
  gaveBack(sessionId: string, requestId: string): boolean {
    return this.givenBack.has(placeOf(sessionId, requestId));
  }

  /** The conversations are deleted: nobody can ask about them any more. */
  forget(sessionIds: readonly string[]): void {
    const gone = new Set(sessionIds);
    for (const [place, { sessionId }] of this.asked) if (gone.has(sessionId)) this.asked.delete(place);
  }

  private trim(): void {
    let chars = 0;
    for (const asked of this.asked.values()) chars += asked.chars;
    const letGo = (enough: () => boolean, least = 0) => {
      for (const [place, asked] of this.asked) {
        if (enough()) return;
        if (asked.running || asked.chars < least) continue;
        this.asked.delete(place);
        chars -= asked.chars;
      }
    };
    const light = () => chars <= MAX_REPLY_CHARS;
    letGo(light, LARGE_REPLY_CHARS);
    letGo(() => light() && this.asked.size <= MAX_REQUESTS);
  }
}
