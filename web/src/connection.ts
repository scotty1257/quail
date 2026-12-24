import type { z } from 'zod';
import type { ErrorCode } from '../../src/engine/protocol/errors';
import type { Frame } from '../../src/engine/protocol/frames';
import type { Method, methodSchemas } from '../../src/engine/protocol/intents';
import type { MethodResult } from '../../src/engine/protocol/results';
import { PROTOCOL } from '../../src/engine/protocol/version';

export type EventFrame = Extract<Frame, { kind: 'event' }>;
/** Whether a conversation runs or waits for its owner; every client gets it, whatever it follows. */
export type LiveFrame = Extract<Frame, { kind: 'live' }>;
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

/** A failed request: the protocol's error code and its sentence, shown to the owner as it is. */
export class RequestError extends Error {
  constructor(
    readonly code: ErrorCode | 'offline',
    message: string,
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
  /** setTimeout by default; the tests run the retries at once and record the delays. */
  schedule?: (ms: number, fn: () => void) => void;
}

/** What a client following a conversation does when the socket comes back. */
export interface Follower {
  /** The last seq this client has folded for the conversation. */
  lastSeq(): number;
  /** The engine generation the hub named in the reply that gave that seq; sent back so a reopened engine resets us. */
  generation?(): string | undefined;
  /** The attach reply: a snapshot, with `reset: true` when the frames that follow are a replay to fold from empty. */
  attached(result: Record<string, unknown>): void;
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
  private nextId = 0;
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
  private readonly pending = new Map<
    string,
    { resolve: (r: Record<string, unknown>) => void; reject: (e: Error) => void }
  >();
  /** Requests made before the socket was ready, sent once it is. `sessionId` is the conversation one is for, if any. */
  private readonly queued: { text: string; sessionId?: string }[] = [];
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
  private readonly eventListeners = new Set<(frame: EventFrame) => void>();
  private readonly liveListeners = new Set<(frame: LiveFrame) => void>();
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
    this.stopped = true;
    this.epoch += 1;
    const socket = this.socket;
    this.socket = undefined;
    if (socket) {
      socket.onopen = null;
      socket.onmessage = null;
      socket.onclose = null;
      socket.close();
    }
    this.failWaiting();
    this.setState('signedOut');
  }

  /**
   * Sends a request and resolves with its reply's result, typed from the method (protocol/results.ts). The engine
   * builds that reply against the same type, so the page reads it without casting.
   */
  request<M extends Method>(method: M, params: MethodParams<M>): Promise<MethodResult<M>> {
    this.nextId += 1;
    const requestId = `r${this.nextId}`;
    const text = JSON.stringify({ kind: 'request', requestId, method, params });
    return new Promise((resolve, reject) => {
      // The result is the method's: the engine's handler for it is checked against MethodResult<M>.
      this.pending.set(requestId, { resolve: (r) => resolve(r as MethodResult<M>), reject });
      if (this.state === 'ready') this.socket?.send(text);
      else this.queued.push({ text, ...sessionOf(params) });
    });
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
      this.nextId += 1;
      const requestId = `r${this.nextId}`;
      this.binaryReplies.set(requestId, { resolve, reject });
      this.pending.set(requestId, {
        resolve: () => {},
        reject: (e) => {
          this.binaryReplies.delete(requestId);
          reject(e);
        },
      });
      const text = JSON.stringify({ kind: 'request', requestId, method, params });
      if (this.state === 'ready') this.socket?.send(text);
      else this.queued.push({ text, ...sessionOf(params) });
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

  private open(): void {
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
      this.capabilities = Array.isArray(frame.capabilities) ? frame.capabilities : [];
      this.ready();
      return;
    }
    if (frame.kind === 'reply') {
      const waiting = this.pending.get(frame.requestId);
      if (!waiting) return;
      this.pending.delete(frame.requestId);
      const binary = this.binaryReplies.get(frame.requestId);
      this.binaryReplies.delete(frame.requestId);
      if (frame.ok && binary) this.awaitingBinary.push({ result: frame.result, ...binary });
      else if (frame.ok) waiting.resolve(frame.result);
      else waiting.reject(new RequestError(frame.error.code, frame.error.message));
      return;
    }
    if (frame.kind === 'event') for (const fn of this.eventListeners) fn(frame);
    if (frame.kind === 'live') for (const fn of this.liveListeners) fn(frame);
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
    const waiting: string[] = [];
    for (const { text, sessionId } of this.queued.splice(0)) {
      if (sessionId !== undefined && this.followers.has(sessionId)) waiting.push(text);
      else socket?.send(text);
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
          if (e.code === 'notFound') this.followers.delete(sessionId);
        },
      ),
    );
    if (waiting.length === 0) return;
    // A socket that dropped meanwhile failed these with the rest (failWaiting), so only the same, open socket sends.
    void Promise.allSettled(attaches).then(() => {
      if (this.socket !== socket || this.state !== 'ready') return;
      for (const text of waiting) if (this.pending.has(requestIdOf(text))) socket?.send(text);
    });
  }

  /**
   * The socket went away. Requests in flight are failed: their replies may be lost, and the hub keeps running what
   * they started, so the page shows the error and the attach brings back what happened.
   */
  private lost(): void {
    this.failWaiting();
    this.setState('offline');
  }

  /**
   * Fails every request in flight, a part awaited as binary included, and drops the ones not yet sent: no reply can
   * reach them now.
   */
  private failWaiting(): void {
    const dropped = new RequestError('offline', 'The connection dropped.');
    for (const [, waiting] of this.pending) waiting.reject(dropped);
    for (const waiting of this.awaitingBinary.splice(0)) waiting.reject(dropped);
    this.pending.clear();
    this.binaryReplies.clear();
    this.queued.length = 0;
  }

  /** Asks the probe; a probe that fails to answer at all lets the socket try, since the server checks it anyway. */
  private async signedIn(epoch: number): Promise<boolean> {
    const signedIn = await (this.o.probeSignedIn?.() ?? Promise.resolve(true)).catch(() => true);
    // An answer about a session the owner has since signed out of says nothing about the one that followed.
    if (epoch !== this.epoch) return signedIn;
    if (!signedIn) {
      this.stopped = true;
      this.setState('signedOut');
    }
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
    this.retryMs = Math.min(this.retryMs * 2, MAX_RETRY_MS);
    (this.o.schedule ?? ((ms, fn) => void setTimeout(fn, ms)))(wait, () => {
      if (!this.stopped && epoch === this.epoch) this.open();
    });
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

/** The conversation a request's params name, for holding it back until that conversation is attached again. */
function sessionOf(params: unknown): { sessionId?: string } {
  const id = (params as { sessionId?: unknown } | null)?.sessionId;
  return typeof id === 'string' ? { sessionId: id } : {};
}

function requestIdOf(text: string): string {
  return (JSON.parse(text) as { requestId: string }).requestId;
}
