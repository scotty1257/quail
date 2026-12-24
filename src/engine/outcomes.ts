import type { RequestOutcome } from './protocol/results';

/** How many requests that change a conversation the hub keeps the reply to (request.outcome). */
const MAX_REQUESTS = 64;

/**
 * The most those replies may hold together, in characters of their JSON. A message taken back brings its pictures, up
 * to a megabyte a reply, and the server on Fly has 2 GB for everything.
 */
export const MAX_REPLY_CHARS = 8 * 1024 * 1024;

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
}

/** The place of an id in a conversation: a client may only speak of requests in one it follows. */
const placeOf = (sessionId: string, requestId: string) => `${sessionId}\n${requestId}`;

/**
 * What became of the requests that must not be made twice (ONCE_METHODS), by the id the client gave each. The oldest
 * replies go first once there are too many or they hold too much; a request still running is never let go.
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
   * The reply to an earlier request in this conversation, waited for while the host is at work on it. Null when none
   * is known: the client then takes it for one that never came and may make it again, so it is refused from here on. Its
   * bytes can still be on their way, on a socket the server has not seen the end of.
   */
  async outcome(sessionId: string, requestId: string): Promise<RequestOutcome | null> {
    const place = placeOf(sessionId, requestId);
    const asked = this.asked.get(place);
    if (asked) {
      await asked.served;
      if (asked.reply) return asked.reply;
    }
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
    for (const [place, asked] of this.asked) {
      if (this.asked.size <= MAX_REQUESTS && chars <= MAX_REPLY_CHARS) return;
      if (asked.running) continue;
      this.asked.delete(place);
      chars -= asked.chars;
    }
  }
}
