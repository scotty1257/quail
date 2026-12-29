import type { Readable, Writable } from 'node:stream';
import { BrowserError } from './errors';

/** A frame as Chrome describes it when a document is shown in it. */
export interface FrameInfo {
  id: string;
  parentId?: string;
  url: string;
  urlFragment?: string;
}

/** What the events used here carry; each event has some of these. */
export interface EventParams {
  frameId?: string;
  parentFrameId?: string;
  frame?: FrameInfo;
  url?: string;
  reason?: string;
  /** Of a trip that starts: to another document (`differentDocument`), a reload, or a step back or forward. */
  navigationType?: string;
  type?: string;
  message?: string;
  sessionId?: string;
  suggestedFilename?: string;
  targetInfo?: { targetId: string; type: string; url: string; openerId?: string; canAccessOpener?: boolean };
  context?: {
    id?: number;
    uniqueId: string;
    origin: string;
    name: string;
    auxData?: { frameId?: string; isDefault?: boolean };
  };
  executionContextUniqueId?: string;
  executionContextId?: number;
  /** Of a binding that was called: its name, and what it was called with. */
  name?: string;
  payload?: string;
  args?: { type: string; value?: unknown; description?: string }[];
  exceptionDetails?: { text: string; exception?: { description?: string }; url?: string; lineNumber?: number };
  entry?: { source: string; level: string; text: string; url?: string };
  requestId?: string;
  /** The held request whose answer sent the page on to this one. */
  redirectedRequestId?: string;
  resourceType?: string;
  request?: { url: string; method: string; headers: Record<string, string> };
  response?: { url: string; status: number; statusText: string; remoteIPAddress?: string };
  errorText?: string;
  canceled?: boolean;
}

/** Something that happened in Chrome: in the page of `sessionId`, or in the browser itself without one. */
export interface CdpEvent {
  method: string;
  params: EventParams;
  sessionId?: string;
}

interface Reply {
  id: number;
  result?: unknown;
  error?: { message: string };
}

interface Waiting {
  method: string;
  resolve: (result: never) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
}

const BROKEN =
  "The browser sent something quail couldn't read, so quail closed it. Use open to start it again, and look at another page.";

/** How long a command may take: a page that is busy answers late, one that hangs never does. */
const COMMAND_MS = 10_000;

/**
 * The largest message that is read, in bytes. A picture of a large window has a few million; what a page sends out comes
 * whole and twice over in Fetch.requestPaused, which can't leave it out, so a page alone decides how large that is.
 */
const MAX_MESSAGE = 64 * 1024 * 1024;
/** How much of a larger one is kept, to tell what it was: its method or number, and its first parameter. */
const HEAD = 512;
/**
 * The large events that can be done without: what a page logs, loads and sends. A request that was held for quail's word
 * comes with its number, so that it is refused. Without any other event quail wouldn't know the page any more.
 */
const CAN_MISS = /^(Runtime\.(consoleAPICalled|exceptionThrown)|Log\.entryAdded|Network\.\w+|Fetch\.requestPaused)$/;

/**
 * Chrome's DevTools protocol over its two pipe ends (--remote-debugging-pipe): JSON messages, each ended by a NUL byte.
 * A pipe and not a port, so no other program on the Mac can drive the browser, and Chrome ends when quail does.
 */
export class CdpPipe {
  private last = 0;
  private waiting = new Map<number, Waiting>();
  private ended?: BrowserError;
  /** What came of a message whose end hasn't come yet, piece by piece, and its size. */
  private pieces: Buffer[] = [];
  private size = 0;

  constructor(
    private out: Writable,
    input: Readable,
    private onEvent: (e: CdpEvent) => void,
    /** Something came that quail can't go on after: the browser has to go. */
    private onBroken: (why: BrowserError) => void,
  ) {
    input.on('data', (chunk: Buffer) => {
      try {
        this.take(chunk);
      } catch {
        this.onBroken(new BrowserError(BROKEN, 'closed'));
      }
    });
    // The browser is gone; whoever watches the process says so (Chrome.end).
    input.on('error', () => {});
    out.on('error', () => {});
  }

  /** Sends a command to a page's session, or to the browser itself, and answers with its result. */
  send<T = unknown>(method: string, params: object = {}, o: { session?: string; ms?: number } = {}): Promise<T> {
    if (this.ended) return Promise.reject(this.ended);
    const id = ++this.last;
    return new Promise<T>((resolve, reject) => {
      // Not unref'd: Chrome and its pipes don't keep quail running, a command that waits for its answer does.
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        reject(new BrowserError('The page did not answer in time.', 'timeout'));
      }, o.ms ?? COMMAND_MS);
      this.waiting.set(id, { method, resolve: resolve as Waiting['resolve'], reject, timer });
      this.out.write(`${JSON.stringify({ id, method, params, sessionId: o.session })}\0`);
    });
  }

  /** Ends every waiting command, and each later one, with `why`. */
  end(why: BrowserError): void {
    this.ended ??= why;
    for (const { reject, timer } of this.waiting.values()) {
      clearTimeout(timer);
      reject(this.ended);
    }
    this.waiting.clear();
  }

  /** Takes in what came, looking for the end of a message in that alone: what came before had none. */
  private take(chunk: Buffer): void {
    let rest = chunk;
    for (let end = rest.indexOf(0); end >= 0; end = rest.indexOf(0)) {
      this.keep(rest.subarray(0, end));
      rest = rest.subarray(end + 1);
      const [message, { size }] = [Buffer.concat(this.pieces), this];
      this.pieces = [];
      this.size = 0;
      if (size > MAX_MESSAGE) this.tooLarge(message.toString('latin1', 0, HEAD));
      else this.receive(JSON.parse(message.toString('utf8')));
    }
    this.keep(rest);
  }

  /** Keeps a piece of a message; of one that is too large only its head. */
  private keep(piece: Buffer): void {
    this.size += piece.length;
    this.pieces.push(piece);
    if (this.size > MAX_MESSAGE) this.pieces = [Buffer.from(Buffer.concat(this.pieces).subarray(0, HEAD))];
  }

  /** Does without a message that is too large, by how it starts. */
  private tooLarge(head: string): void {
    const id = /^\{"id":(\d+),/.exec(head)?.[1];
    if (id !== undefined) {
      this.receive({ id: Number(id), error: { message: 'the answer is too large' } });
      return;
    }
    const [, method = '', requestId] =
      /^\{"method":"([\w.]+)","params":\{(?:"requestId":"([^"\\]+)")?/.exec(head) ?? [];
    const isHeld = method === 'Fetch.requestPaused';
    if (!CAN_MISS.test(method) || (isHeld && !requestId)) throw new Error('A message is too large.');
    if (isHeld) this.receive({ method, params: { requestId } });
  }

  private receive(message: Reply | CdpEvent): void {
    if (!('id' in message)) {
      if (!this.ended) this.onEvent(message as CdpEvent);
      return;
    }
    const asked = this.waiting.get(message.id);
    if (!asked) return;
    this.waiting.delete(message.id);
    clearTimeout(asked.timer);
    // A page that went away takes its session and its contexts with it, which is what an error here nearly always is.
    if (message.error) asked.reject(new BrowserError(`${asked.method}: ${message.error.message}`, 'gone'));
    else asked.resolve(message.result as never);
  }
}
