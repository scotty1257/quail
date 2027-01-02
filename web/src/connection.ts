import type { z } from 'zod';
import type { ErrorCode } from '../../src/engine/protocol/errors';
import type { Frame } from '../../src/engine/protocol/frames';
import type { Method, methodSchemas } from '../../src/engine/protocol/intents';
import type { MethodResult, RequestOutcome } from '../../src/engine/protocol/results';
import { ONCE_METHODS, PROTOCOL } from '../../src/engine/protocol/version';
import { heldBackText, holdsWork, isLate, LATE, type Press, pressOf, tooLateText } from './late';
import { confirmWithPasskey } from './webauthn';

export type EventFrame = Extract<Frame, { kind: 'event' }>;
/** Whether a conversation runs or waits for its owner; every client gets it, whatever it follows. */
export type LiveFrame = Extract<Frame, { kind: 'live' }>;
/** The saved conversations changed, and which of them are gone; every client gets it. */
export type SavedFrame = Extract<Frame, { kind: 'saved' }>;
/** Something about the assistant changed: numbers alone, for the page to ask for the rest. Every client gets it. */
export type AssistantFrame = Extract<Frame, { kind: 'assistant' }>;
export type PicturesFrame = Extract<Frame, { kind: 'pictures' }>;
export type MethodParams<M extends Method> = z.input<(typeof methodSchemas)[M]>;
export type { MethodResult };
export type ConnectionState = 'connecting' | 'ready' | 'offline' | 'signedOut';

/**
 * The part of the browser's WebSocket the connection uses, so the tests can hand it a socket wired to a hub. It only
 * ever sends text: the engine counts a binary message from a client as an invalid frame. It receives text frames and,
 * after a viewer.mesh reply, one ArrayBuffer.
 */
export interface WebSocketLike {
  send(data: string): void;
  close(): void;
  onopen: (() => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: { code: number }) => void) | null;
  onerror: (() => void) | null;
}

/**
 * Why the page did not get an answer, beside the engine's own codes: `offline` when the connection dropped, `late` when
 * it was back too late for a change (late.ts), `signedOut` for a change asked for with nobody signed in. The engine
 * never heard of the last two, and neither is asked again by itself (untilAnswered).
 */
type NoAnswer = 'offline' | 'late' | 'signedOut';

/** A failed request: the protocol's error code and its sentence, shown to the owner as it is. */
export class RequestError extends Error {
  constructor(
    readonly code: ErrorCode | NoAnswer,
    message: string,
    /** With 'offline': the request had gone out when the connection dropped, so the engine may have acted on it. */
    readonly sent = false,
  ) {
    super(message);
  }
}

/**
 * Whether a request failed because the connection dropped before its answer came. That is no refusal: the engine may
 * have done what was asked, or never heard of it, so nothing the page holds may be let go of because of it.
 */
export function connectionDropped(e: unknown): boolean {
  return (e as { code?: unknown } | null | undefined)?.code === 'offline';
}

/**
 * Whether the engine may have acted on a request that failed: it went out, the connection dropped, and nothing can say
 * what became of it. A request the engine says it never had is one that did not arrive.
 */
export function mayHaveArrived(e: unknown): boolean {
  return connectionDropped(e) && (e as { sent?: unknown }).sent === true;
}

/** Whether the engine would do it once the owner confirmed with their passkey that it is them. */
const needsPasskey = (e: unknown): e is RequestError => e instanceof RequestError && e.code === 'needsPasskey';

/** What the page says when it can't find out what became of a request (Connection.outcomeOf). */
const CANNOT_TELL = 'Quail can’t tell whether that went through. Look in the conversation before you do it again.';
const CANNOT_TELL_MESSAGE =
  'Quail can’t tell whether your last message arrived. Look for it in the conversation before you send it again.';
const CANNOT_TELL_LISTED =
  'Quail can’t tell whether that went through. Look for it in the list before you do it again.';
const CANNOT_TELL_ASSISTANT =
  'Quail can’t tell whether that went through. Look at the Assistant page before you do it again.';
const CANNOT_TELL_PICTURES =
  'Quail can’t tell whether that went through. Look at the Pictures page before you do it again.';
const CANNOT_TELL_UNDO = 'Quail can’t tell whether that went through. Look at your facts before you do it again.';

/** The requests whose effect the list they were made from shows. */
const IN_A_LIST: ReadonlySet<Method> = new Set([
  'sessions.delete',
  'schedules.add',
  'schedules.run',
  'money.import',
  'money.account.save',
  'money.holding.save',
]);

function cannotTell(method: Method): string {
  if (method === 'turn.submit') return CANNOT_TELL_MESSAGE;
  if (method === 'memory.undo') return CANNOT_TELL_UNDO;
  if (method.startsWith('assistant.')) return CANNOT_TELL_ASSISTANT;
  if (method.startsWith('pictures.')) return CANNOT_TELL_PICTURES;
  return IN_A_LIST.has(method) ? CANNOT_TELL_LISTED : CANNOT_TELL;
}

/** Whether a change was not made because the connection was back too late for it (late.ts). */
export function cameTooLate(e: unknown): boolean {
  return (e as { code?: unknown } | null | undefined)?.code === 'late';
}

/** For a request whose refusals are not the owner's to hear: says only that the engine never answered it. */
export function saysLost(lost: (message: string) => void): (e: unknown) => void {
  return (e) => {
    if (connectionDropped(e) || cameTooLate(e)) lost((e as Error).message);
  };
}

/**
 * Asks until the engine answers, yes or no: a request a dropped connection failed is made again, and waits for the
 * next socket. Only for requests that may be made twice (a read, an attach), as the engine may have heard the first.
 */
export async function untilAnswered<T>(ask: () => Promise<T>): Promise<T> {
  for (;;) {
    try {
      return await ask();
    } catch (e) {
      if (!connectionDropped(e)) throw e;
    }
  }
}

/** A message this page sent and cannot say arrived, for as long as it can't (Connection.unsure). */
export interface UnsureMessage {
  text: string;
  /** It had gone out when the connection dropped. One that had not goes with the next connection. */
  sent: boolean;
}

/** A Stop the page cannot say arrived. */
export interface UnsureStop {
  stop: true;
  sent: boolean;
}

export type Unsure = UnsureMessage | UnsureStop;

const NONE_UNSURE: readonly Unsure[] = [];

export const DROPPED = 'The connection dropped.';

/** What the page says of a change asked for with nobody signed in. */
const SIGNED_OUT = 'You are signed out, so Quail did not do that.';

export interface ConnectionOptions {
  url: string;
  socket?: (url: string) => WebSocketLike;
  /**
   * Whether the sign-in holds (GET /auth/me). Asked before the first socket, so a signed-out visit never opens one the
   * server refuses (the browser logs that refusal as an error), and again after a socket closed without ever opening,
   * since a browser can't read the upgrade's 401. False means signed out, and connecting stops; a probe that throws has
   * no answer, and the socket is tried.
   */
  probeSignedIn?: () => Promise<boolean>;
  /**
   * Has the owner confirm that it is them, when the engine asks for that (`needsPasskey`). Their passkey by default.
   * Throws an Error with a sentence to show, or a DOMException when they gave up.
   */
  confirm?: () => Promise<void>;
  /** setTimeout by default; the tests run the retries at once and record the delays. */
  schedule?: (ms: number, fn: () => void) => void;
}

/**
 * How many connections in a row may drop with a conversation's attach unanswered before the page lets go of it. An
 * attach that brings the engine down would otherwise be asked again for ever, about once a second, and take every other
 * conversation with it; the desktop app stops restarting its engine at the sixth exit in a minute (engineproc.ts).
 */
export const MAX_ATTACH_DROPS = 5;

/** What a client following a conversation does when the socket comes back. */
export interface Follower {
  /** The last seq this client has folded for the conversation. */
  lastSeq(): number;
  /** The engine generation the hub named in the reply that gave that seq; sent back so a reopened engine resets us. */
  generation?(): string | undefined;
  /** The attach reply: a snapshot, with `reset: true` when the frames that follow are a replay to fold from empty. */
  attached(result: Record<string, unknown>): void;
  /**
   * The engine refused the attach after a reconnect. The connection goes on following, and asks again on the next
   * socket, unless there is no such conversation (`notFound`).
   */
  refused?(why: RequestError): void;
  /** The connection no longer follows the conversation: MAX_ATTACH_DROPS connections in a row dropped as it attached. */
  letGo?(): void;
}

/**
 * A request as it goes on the wire. `sessionId` is the conversation it is for, if any. One with a `press` is too late to
 * send HOLDS_MS after it was `asked` for.
 */
interface Outgoing {
  requestId: string;
  method: Method;
  text: string;
  sessionId?: string;
  press?: Press;
  /** The clock (Date.now) when the page asked. */
  asked: number;
}

function generationParam(generation: string | undefined): { generation?: string } {
  return generation === undefined ? {} : { generation };
}

const FIRST_RETRY_MS = 1000;
const MAX_RETRY_MS = 30_000;

/**
 * The browser's one connection to quail web: the desktop protocol over a WebSocket. It says hello, sends requests and
 * matches replies by id, hands event frames to listeners, and when the socket drops it reconnects with backoff
 * (1 s doubling to 30 s) and re-attaches every conversation it follows from the last frame it folded, so a turn that
 * ran while the phone slept shows up complete.
 */
export class Connection {
  private readonly o: ConnectionOptions;
  private socket?: WebSocketLike;
  private state: ConnectionState = 'offline';
  private retryMs = FIRST_RETRY_MS;
  /** The try that waits for its turn after a drop (retry). */
  private waitingTry: (() => void) | undefined;
  private nextId = 0;
  /**
   * This page load's own start for its request ids, so none is ever another tab's or an earlier load's: the hub finds
   * a request it answered by its id (request.outcome).
   */
  private readonly idPrefix = `${PAGE_ID}${randomHex(2)}`;
  private stopped = false;
  /**
   * Counts sign-outs. A reconnect timer or a sign-in probe started before one belongs to the session that ended, and
   * does nothing when it comes back to a later count.
   */
  private epoch = 0;
  /** The engine's version, from the last ready frame. */
  engineVersion?: string;
  /**
   * What the engine offers, from the last ready frame; empty before one came. Set before the 'ready' state is heard,
   * so a listener that reads it then sees this engine's list. The page hides what needs a capability the engine left
   * out (`voice`: speech in and out).
   */
  capabilities: readonly string[] = [];
  /** Which start of the engine the socket reached, from its ready frame; an engine before 1.25 names none. */
  private instance?: string;
  private readonly pending = new Map<
    string,
    /**
     * `sent` once it has gone out on a socket: until then the engine cannot have heard of it. `attaches` is the
     * conversation a session.attach is for, and `told` what the page says of the request while it can't tell whether it
     * arrived (saidOf).
     */
    {
      resolve: (r: Record<string, unknown>) => void;
      reject: (e: Error) => void;
      sent?: true;
      attaches?: string;
      told?: Said;
    }
  >();
  /** How many connections in a row have dropped with each conversation's attach unanswered; none once it is answered. */
  private readonly attachDrops = new Map<string, number>();
  /** Requests made before the socket was ready, sent once it is. */
  private readonly queued: Outgoing[] = [];
  /** Requests for conversations this socket is still attaching to, sent once it has (ready). */
  private behindAttach: Outgoing[] = [];
  /**
   * requestBinary calls whose reply came and whose binary message is next, oldest first. The engine sends the reply
   * and its binary back to back on one ordered channel, so each binary message belongs to the oldest one waiting.
   */
  private readonly awaitingBinary: {
    result: Record<string, unknown>;
    resolve: (r: { result: Record<string, unknown>; bytes: ArrayBuffer }) => void;
    reject: (e: Error) => void;
  }[] = [];
  /** Request ids whose ok reply is followed by a binary message (viewer.mesh). */
  private readonly binaryReplies = new Map<
    string,
    { resolve: (r: { result: Record<string, unknown>; bytes: ArrayBuffer }) => void; reject: (e: Error) => void }
  >();
  /** The messages and Stops each conversation's page cannot say arrived, oldest first, by request id. */
  private readonly unsures = new Map<string, { requestId: string; unsure: Unsure }[]>();
  /** What unsure() gives for each conversation: a new array each time it changes, as useSyncExternalStore needs. */
  private readonly unsureViews = new Map<string, readonly Unsure[]>();
  private readonly unsureListeners = new Set<() => void>();
  private readonly eventListeners = new Set<(frame: EventFrame) => void>();
  private readonly liveListeners = new Set<(frame: LiveFrame) => void>();
  private readonly savedListeners = new Set<(frame: SavedFrame) => void>();
  private readonly assistantListeners = new Set<(frame: AssistantFrame) => void>();
  private readonly picturesListeners = new Set<(frame: PicturesFrame) => void>();
  /** The passkey check that is on the screen now: what needs one meanwhile waits for the same. */
  private confirming?: Promise<void>;
  private readonly stateListeners = new Set<(state: ConnectionState) => void>();
  private readonly followers = new Map<string, Follower>();

  constructor(o: ConnectionOptions) {
    this.o = o;
  }

  /** Connect, asking first whether this browser is signed in. */
  connect(): void {
    this.stopped = false;
    if (!this.o.probeSignedIn) {
      this.open();
      return;
    }
    this.setState('connecting');
    void this.openIfSignedIn();
  }

  /** Stop for good (signing out): no reconnect. */
  close(): void {
    this.stopped = true;
    this.socket?.close();
  }

  /**
   * The owner signed out here. The socket is let go of and its handlers taken off before it is closed, so neither
   * its close (which arrives later) nor a frame still on its way is heard: nothing retries, what was waiting fails,
   * and the page hears 'signedOut' without an 'offline' before it. A reconnect already waiting on its timer is
   * cancelled too, so it cannot open a second socket after a quick sign-in. `connect()` starts again after that.
   */
  signedOut(): void {
    const socket = this.socket;
    this.socket = undefined;
    if (socket) {
      socket.onopen = null;
      socket.onmessage = null;
      socket.onclose = null;
      socket.close();
    }
    this.endSession();
  }

  /**
   * The sign-in is over, by the owner or by the server: no timer or probe of it counts any more, and what waits for an
   * answer fails now, so a message cut off before cannot come back after the next sign-in.
   */
  private endSession(): void {
    this.stopped = true;
    this.epoch += 1;
    this.failWaiting();
    this.setState('signedOut');
  }

  /**
   * Sends a request and resolves with its reply's result, typed from the method (protocol/results.ts). The engine
   * builds that reply against the same type, so the page reads it without casting.
   *
   * A request that must not be made twice (ONCE_METHODS) waits for its reply over a dropped connection: what became of
   * it is asked on the next socket. It fails as dropped when the engine never heard of it, and when nobody can tell
   * (mayHaveArrived), which its message then says.
   *
   * One that the engine wants the owner's passkey for has them confirm, and is made once more. It did nothing the first
   * time, so that is another request, with an id of its own.
   */
  request<M extends Method>(method: M, params: MethodParams<M>): Promise<MethodResult<M>> {
    // The result is the method's: the engine's handler for it is checked against MethodResult<M>.
    return this.requested(method, params, { mayConfirm: true }) as Promise<unknown> as Promise<MethodResult<M>>;
  }

  /** What `again` gives once the owner confirmed, for a request that failed with `e` because they hadn't. */
  private async onceConfirmed<T>(e: unknown, again: () => Promise<T>): Promise<T> {
    if (!needsPasskey(e)) throw e;
    const { epoch } = this;
    await this.confirmed(e);
    // Signed out meanwhile: this was for the one who was signed in.
    if (epoch !== this.epoch) throw new RequestError('signedOut', SIGNED_OUT);
    return again();
  }

  /** Waits until the owner confirmed. Throws `why` when they didn't, or what stood in the way in its own words. */
  private async confirmed(why: RequestError): Promise<void> {
    this.confirming ??= (this.o.confirm ?? confirmWithPasskey)().finally(() => {
      this.confirming = undefined;
    });
    try {
      await this.confirming;
    } catch (e) {
      // The browser's own error is for whoever wrote the page: "The operation either timed out or was not allowed."
      throw e instanceof DOMException || !(e instanceof Error) ? why : new RequestError(why.code, e.message);
    }
  }

  /** `mayConfirm`: not for the one that is made after that, or a page could ask the owner for ever. */
  private requested(
    method: Method,
    params: unknown,
    { mayConfirm }: { mayConfirm: boolean },
  ): Promise<Record<string, unknown>> {
    const requestId = this.newRequestId();
    const { sessionId } = sessionOf(params);
    const reply = new Promise<Record<string, unknown>>((resolve, reject) => {
      this.pending.set(requestId, {
        resolve,
        reject,
        ...(method === 'session.attach' ? { attaches: sessionId } : {}),
        ...saidOf(method, params),
      });
      this.ask(requestId, method, params);
    });
    const { epoch } = this;
    const answered = ONCE_METHODS.has(method)
      ? reply.catch((e) => this.outcomeOf(e, { method, sessionId, asked: requestId, epoch }))
      : reply;
    const again = () => this.requested(method, params, { mayConfirm: false });
    const heard = mayConfirm ? answered.catch((e) => this.onceConfirmed(e, again)) : answered;
    if (SAID_WHILE_UNSURE.has(method) && sessionId !== undefined) {
      const known = () => this.setUnsure(sessionId, requestId, undefined);
      heard.then(known, known);
    }
    return heard;
  }

  /**
   * What the engine replied to a request that failed because the connection dropped after it went out. Asked again after
   * each further drop, as it only reads; given up when the owner signs out (`epoch` is the sign-in it was made in).
   * Throws when there is no reply to give, so what was asked can be offered again. "Never heard of it" is believed only
   * from the engine the request went to: one that has started since may have run it before. A refusal to say (the
   * conversation is gone, or the page stopped following it) leaves it open too.
   */
  private async outcomeOf(
    dropped: unknown,
    { method, sessionId, asked, epoch }: { method: Method; sessionId?: string; asked: string; epoch: number },
  ): Promise<Record<string, unknown>> {
    if (!mayHaveArrived(dropped)) throw dropped;
    const { instance } = this;
    let told: RequestOutcome | 'neverCame' | 'cannotTell' | undefined;
    while (told === undefined && !this.stopped && epoch === this.epoch)
      told = await this.request('request.outcome', { sessionId, asked }).then(
        ({ reply }) => reply ?? (instance !== undefined && instance === this.instance ? 'neverCame' : 'cannotTell'),
        (e) => (connectionDropped(e) ? undefined : 'cannotTell'),
      );
    if (told === undefined) throw dropped;
    if (told === 'neverCame') throw new RequestError('offline', DROPPED);
    if (told === 'cannotTell') throw new RequestError('offline', cannotTell(method), true);
    if (!told.ok) throw new RequestError(told.error.code, told.error.message);
    return told.result;
  }

  private newRequestId(): string {
    this.nextId += 1;
    return `${this.idPrefix}-${this.nextId}`;
  }

  /**
   * Sends a request now, or once the socket is ready. A change asked for after a sign-out is refused, never held: what
   * still asked in the session that ended (a Stop being sent again, a pane putting its view away) must not go out for
   * whoever signs in next.
   */
  private ask(requestId: string, method: Method, params: unknown): void {
    if (this.state === 'signedOut' && LATE[method] !== 'reads') {
      this.fail(requestId, new RequestError('signedOut', SIGNED_OUT));
      return;
    }
    const request = {
      requestId,
      method,
      text: JSON.stringify({ kind: 'request', requestId, method, params }),
      ...sessionOf(params),
      press: pressOf(method, params),
      asked: Date.now(),
    };
    const { sessionId } = request;
    // What was asked of a conversation while offline still waits for its attach: this was pressed after it.
    const behind = sessionId !== undefined && this.behindAttach.some((r) => r.sessionId === sessionId);
    if (this.state === 'ready' && !behind) {
      this.transmit(request);
      return;
    }
    (behind ? this.behindAttach : this.queued).push(request);
    const told = this.pending.get(requestId)?.told;
    if (told) this.setUnsure(told.sessionId, requestId, { ...told.said, sent: false });
  }

  /** Fails a request that has not gone out. */
  private fail(requestId: string, why: RequestError): void {
    const waiting = this.pending.get(requestId);
    this.pending.delete(requestId);
    waiting?.reject(why);
  }

  /**
   * Puts a request on the socket, unless it has failed meanwhile or came too late (whyLate). `notDone` has the first
   * change of each conversation that did, among the requests that waited for the same socket.
   */
  private transmit(request: Outgoing, notDone = new Map<string, Press>()): void {
    const { requestId, text } = request;
    const waiting = this.pending.get(requestId);
    if (!waiting) return;
    const late = whyLate(request, notDone);
    if (late !== undefined) {
      this.fail(requestId, new RequestError('late', late));
      return;
    }
    waiting.sent = true;
    this.socket?.send(text);
    if (waiting.told) this.setUnsure(waiting.told.sessionId, requestId, undefined);
  }

  /** Notes that the page can't say a request arrived, or (undefined) that it knows, or will be told on this socket. */
  private setUnsure(sessionId: string, requestId: string, unsure: Unsure | undefined): void {
    const before = this.unsures.get(sessionId) ?? [];
    const after = before.filter((u) => u.requestId !== requestId);
    if (unsure) after.push({ requestId, unsure });
    else if (after.length === before.length) return;
    if (after.length) this.unsures.set(sessionId, after);
    else this.unsures.delete(sessionId);
    this.unsureViews.set(
      sessionId,
      after.map((u) => u.unsure),
    );
    for (const fn of this.unsureListeners) fn();
  }

  /** What was sent to a conversation and the page cannot say arrived: the connection is away, or just back. */
  unsure(sessionId: string): readonly Unsure[] {
    return this.unsureViews.get(sessionId) ?? NONE_UNSURE;
  }

  /** Calls `fn` when what unsure() gives changes. */
  onUnsure(fn: () => void): () => void {
    this.unsureListeners.add(fn);
    return () => this.unsureListeners.delete(fn);
  }

  /**
   * A request answered by a reply and then one binary message (viewer.mesh: the 3D part). Resolves with both once the
   * bytes are in; an error reply rejects at once, as no binary follows it.
   */
  requestBinary<M extends Method>(
    method: M,
    params: MethodParams<M>,
  ): Promise<{ result: Record<string, unknown>; bytes: ArrayBuffer }> {
    return new Promise((resolve, reject) => {
      const requestId = this.newRequestId();
      this.binaryReplies.set(requestId, { resolve, reject });
      this.pending.set(requestId, {
        resolve: () => {},
        reject: (e) => {
          this.binaryReplies.delete(requestId);
          reject(e);
        },
      });
      this.ask(requestId, method, params);
    });
  }

  /** Whether the engine this page last heard from offers `capability`. */
  offers(capability: string): boolean {
    return this.capabilities.includes(capability);
  }

  onEvent(fn: (frame: EventFrame) => void): () => void {
    this.eventListeners.add(fn);
    return () => this.eventListeners.delete(fn);
  }

  /** Calls `fn` when a conversation, followed or not, starts or stops running or waiting (live.ts). */
  onLive(fn: (frame: LiveFrame) => void): () => void {
    this.liveListeners.add(fn);
    return () => this.liveListeners.delete(fn);
  }

  /** Calls `fn` when any client changed the saved conversations (saved.ts, store.ts). */
  onSaved(fn: (frame: SavedFrame) => void): () => void {
    this.savedListeners.add(fn);
    return () => this.savedListeners.delete(fn);
  }

  /** Calls `fn` when something about the assistant changed. The page asks for the rest when `rev` is new to it. */
  onAssistant(fn: (frame: AssistantFrame) => void): () => void {
    this.assistantListeners.add(fn);
    return () => this.assistantListeners.delete(fn);
  }

  /** Calls `fn` with every drawing there is each time one of them changed. Only the app's own windows hear it. */
  onPictures(fn: (frame: PicturesFrame) => void): () => void {
    this.picturesListeners.add(fn);
    return () => this.picturesListeners.delete(fn);
  }

  onState(fn: (state: ConnectionState) => void): () => void {
    this.stateListeners.add(fn);
    fn(this.state);
    return () => this.stateListeners.delete(fn);
  }

  /** Whether there is an engine to ask now. True and false from before the first onState listener hears of it. */
  isReady(): boolean {
    return this.state === 'ready';
  }

  /** Follow a conversation: after every reconnect it is attached again from `lastSeq()`. */
  follow(sessionId: string, follower: Follower): () => void {
    this.followers.set(sessionId, follower);
    return () => this.followers.delete(sessionId);
  }

  /** Follow a conversation no more: there is none to attach again. */
  unfollow(sessionId: string): void {
    this.followers.delete(sessionId);
  }

  private open(): void {
    this.waitingTry = undefined;
    this.setState('connecting');
    const socket = (this.o.socket ?? browserSocket)(this.o.url);
    this.socket = socket;
    let opened = false;
    socket.onopen = () => {
      if (this.socket !== socket) return;
      opened = true;
      socket.send(
        JSON.stringify({
          kind: 'hello',
          protocol: { major: PROTOCOL.major, minor: PROTOCOL.minor },
          client: { name: 'quail web', version: '1' },
          requires: ['hub'],
        }),
      );
    };
    // A frame from a socket the connection has let go of (signed out, or replaced) is not this session's.
    socket.onmessage = (ev) => {
      if (this.socket !== socket) return;
      if (ev.data instanceof ArrayBuffer) this.receiveBinary(ev.data);
      else this.receive(String(ev.data));
    };
    socket.onerror = () => {};
    socket.onclose = () => {
      if (this.socket !== socket) return;
      this.socket = undefined;
      this.lost();
      if (this.stopped) return;
      if (opened) return this.retry();
      void this.afterRefusal();
    };
  }

  /** A binary message: the bytes the oldest waiting requestBinary was promised. One nobody waits for is dropped. */
  private receiveBinary(bytes: ArrayBuffer): void {
    const waiting = this.awaitingBinary.shift();
    if (!waiting) return;
    const expected = waiting.result.bytes;
    if (typeof expected === 'number' && expected !== bytes.byteLength)
      waiting.reject(new RequestError('invalid', `The engine said ${expected} bytes and sent ${bytes.byteLength}.`));
    else waiting.resolve({ result: waiting.result, bytes });
  }

  private receive(text: string): void {
    let frame: Frame;
    try {
      frame = JSON.parse(text) as Frame;
    } catch {
      return;
    }
    if (frame.kind === 'ready') {
      this.engineVersion = frame.engine.version;
      this.instance = frame.engine.instance;
      this.capabilities = Array.isArray(frame.capabilities) ? frame.capabilities : [];
      this.ready();
      return;
    }
    if (frame.kind === 'reply') {
      const waiting = this.pending.get(frame.requestId);
      if (!waiting) return;
      this.pending.delete(frame.requestId);
      if (waiting.attaches !== undefined) this.attachDrops.delete(waiting.attaches);
      const binary = this.binaryReplies.get(frame.requestId);
      this.binaryReplies.delete(frame.requestId);
      if (frame.ok && binary) this.awaitingBinary.push({ result: frame.result, ...binary });
      else if (frame.ok) waiting.resolve(frame.result);
      else waiting.reject(new RequestError(frame.error.code, frame.error.message));
      return;
    }
    if (frame.kind === 'event') for (const fn of this.eventListeners) fn(frame);
    if (frame.kind === 'live') for (const fn of this.liveListeners) fn(frame);
    if (frame.kind === 'saved') for (const fn of this.savedListeners) fn(frame);
    if (frame.kind === 'assistant') for (const fn of this.assistantListeners) fn(frame);
    if (frame.kind === 'pictures') for (const fn of this.picturesListeners) fn(frame);
    if (frame.kind === 'reject') {
      this.stopped = true;
      this.setState('offline');
    }
  }

  private ready(): void {
    this.retryMs = FIRST_RETRY_MS;
    this.setState('ready');
    const socket = this.socket;
    // The new socket follows nothing yet, and the hub refuses a request for a conversation its client has not
    // attached to. So what was asked of a followed conversation while offline waits for that conversation's attach
    // to answer; the rest (an open, a list) goes now.
    const waiting: Outgoing[] = [];
    const notDone = new Map<string, Press>();
    for (const request of this.queued.splice(0)) {
      if (request.sessionId !== undefined && this.followers.has(request.sessionId)) waiting.push(request);
      else this.transmit(request, notDone);
    }
    const attaches = [...this.followers].map(([sessionId, follower]) =>
      this.request('session.attach', {
        sessionId,
        afterSeq: follower.lastSeq(),
        ...generationParam(follower.generation?.()),
      }).then(
        (result) => follower.attached(result),
        // Only the engine's word that there is no such conversation ends the following. After anything else (the
        // connection dropped again, the engine could not open it just now) the next socket asks again.
        (e: RequestError) => {
          if (connectionDropped(e)) return;
          if (e.code === 'notFound') this.unfollow(sessionId);
          follower.refused?.(e);
        },
      ),
    );
    if (waiting.length === 0) return;
    this.behindAttach = waiting;
    // A socket that dropped meanwhile failed these with the rest (failWaiting), so only the same, open socket sends.
    void Promise.allSettled(attaches).then(() => {
      if (this.socket !== socket || this.state !== 'ready') return;
      this.behindAttach = [];
      for (const request of waiting) this.transmit(request, notDone);
    });
  }

  /**
   * The socket went away. Requests in flight are failed: their replies are lost, though the hub keeps running what they
   * started. One that must not be made twice goes on to ask what became of it (outcomeOf); for the rest the page shows
   * the error, and the attach brings back what happened.
   */
  private lost(): void {
    const cut = [...this.pending.values()].flatMap((w) => (w.sent && w.attaches !== undefined ? [w.attaches] : []));
    for (const [requestId, { sent, told }] of this.pending)
      if (sent && told) this.setUnsure(told.sessionId, requestId, { ...told.said, sent: true });
    this.failWaiting();
    for (const sessionId of new Set(cut)) this.attachCut(sessionId);
    this.setState('offline');
  }

  /** A connection dropped before it answered a conversation's attach: after too many in a row, the page lets go of it. */
  private attachCut(sessionId: string): void {
    const drops = (this.attachDrops.get(sessionId) ?? 0) + 1;
    if (drops < MAX_ATTACH_DROPS) {
      this.attachDrops.set(sessionId, drops);
      return;
    }
    this.attachDrops.delete(sessionId);
    const follower = this.followers.get(sessionId);
    this.followers.delete(sessionId);
    follower?.letGo?.();
  }

  /**
   * Fails every request in flight, a part awaited as binary included, and drops the ones not yet sent: no reply can
   * reach them now.
   */
  private failWaiting(): void {
    const dropped = (sent: boolean) => new RequestError('offline', DROPPED, sent);
    for (const [, waiting] of this.pending) waiting.reject(dropped(waiting.sent === true));
    for (const waiting of this.awaitingBinary.splice(0)) waiting.reject(dropped(true));
    this.pending.clear();
    this.binaryReplies.clear();
    this.queued.length = 0;
    this.behindAttach = [];
  }

  /** Asks the probe; a probe that fails to answer at all lets the socket try, since the server checks it anyway. */
  private async signedIn(epoch: number): Promise<boolean> {
    const signedIn = await (this.o.probeSignedIn?.() ?? Promise.resolve(true)).catch(() => true);
    // An answer about a session the owner has since signed out of says nothing about the one that followed.
    if (epoch !== this.epoch) return signedIn;
    if (!signedIn) this.endSession();
    return signedIn;
  }

  private async openIfSignedIn(): Promise<void> {
    const epoch = this.epoch;
    if ((await this.signedIn(epoch)) && !this.stopped && epoch === this.epoch) this.open();
  }

  private async afterRefusal(): Promise<void> {
    const epoch = this.epoch;
    if ((await this.signedIn(epoch)) && epoch === this.epoch) this.retry();
  }

  /** Opens again after the backoff, unless the owner signed out meanwhile: the timer is then the old session's. */
  private retry(): void {
    const wait = this.retryMs;
    const epoch = this.epoch;
    const again = () => {
      if (this.waitingTry !== again) return;
      this.waitingTry = undefined;
      if (!this.stopped && epoch === this.epoch) this.open();
    };
    this.waitingTry = again;
    this.retryMs = Math.min(this.retryMs * 2, MAX_RETRY_MS);
    (this.o.schedule ?? ((ms, fn) => void setTimeout(fn, ms)))(wait, again);
  }

  /**
   * Makes the next try now when one waits for its turn: the network or the window is back, or the owner asked. The
   * waits after it start short again. Nothing otherwise, so a try that is on its way is left alone.
   */
  retryNow(): void {
    if (!this.waitingTry) return;
    this.retryMs = FIRST_RETRY_MS;
    this.waitingTry();
  }

  private setState(state: ConnectionState): void {
    if (this.state === state) return;
    this.state = state;
    for (const fn of this.stateListeners) fn(state);
  }
}

/**
 * /auth/me's answer. The server says yes and no alike with a 200 holding a boolean, so any other reply is not its word:
 * a proxy's 502 while the server restarts must not end a session that still holds. Those throw, and the connection
 * lets the socket try.
 */
export async function readSignedIn(res: Response): Promise<boolean> {
  if (res.status !== 200) throw new Error(`/auth/me answered ${res.status}.`);
  const body = (await res.json()) as { signedIn?: unknown } | null;
  if (typeof body?.signedIn !== 'boolean') throw new Error('/auth/me did not say whether this browser is signed in.');
  return body.signedIn;
}

/** The browser's WebSocket, taking binary messages as ArrayBuffers (not Blobs) so the part decodes at once. */
function browserSocket(url: string): WebSocketLike {
  const socket = new (
    globalThis as unknown as { WebSocket: new (url: string) => WebSocketLike & { binaryType: string } }
  ).WebSocket(url);
  socket.binaryType = 'arraybuffer';
  return socket;
}

/**
 * Why a request that waited for the connection is not sent, or undefined when it is. A change that waited too long is
 * not, and neither is a message or a command that came after one its work depends on: `notDone` remembers the first of
 * each conversation.
 */
function whyLate({ method, sessionId, press, asked }: Outgoing, notDone: Map<string, Press>): string | undefined {
  const before = sessionId === undefined ? undefined : notDone.get(sessionId);
  if (press && isLate(asked)) {
    if (sessionId !== undefined && !before && holdsWork(method)) notDone.set(sessionId, press);
    return tooLateText(press);
  }
  return before && heldBackText(method, before);
}

/** The conversation a request's params name, for holding it back until that conversation is attached again. */
function sessionOf(params: unknown): { sessionId?: string } {
  const id = (params as { sessionId?: unknown } | null)?.sessionId;
  return typeof id === 'string' ? { sessionId: id } : {};
}

/** What the page says of a request it cannot tell about: a message by its words, a Stop as one. */
interface Said {
  sessionId: string;
  said: { text: string } | { stop: true };
}

const SAID_WHILE_UNSURE: ReadonlySet<Method> = new Set(['turn.submit', 'turn.interrupt']);

function saidOf(method: Method, params: unknown): { told?: Said } {
  if (!SAID_WHILE_UNSURE.has(method)) return {};
  const { sessionId, text } = params as { sessionId: string; text?: string };
  return { told: { sessionId, said: text === undefined ? { stop: true } : { text } } };
}

/** What the ids of this page's requests start with: no other tab, and not this one before it was loaded again. */
const PAGE_ID = randomHex(8);

/** Whether this page made the request with this id, on whichever connection. */
export const madeHere = (requestId: unknown): boolean => typeof requestId === 'string' && requestId.startsWith(PAGE_ID);

/** `bytes` random bytes in hex. Not crypto.randomUUID, which a page has only over https or on localhost. */
function randomHex(bytes: number): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (b) => b.toString(16).padStart(2, '0')).join('');
}
