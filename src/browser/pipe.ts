import type { Readable, Writable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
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
  type?: string;
  message?: string;
  sessionId?: string;
  suggestedFilename?: string;
  targetInfo?: { targetId: string; type: string; url: string; openerId?: string };
  context?: { uniqueId: string; origin: string; name: string; auxData?: { frameId?: string } };
  executionContextUniqueId?: string;
  args?: { type: string; value?: unknown; description?: string }[];
  exceptionDetails?: { text: string; exception?: { description?: string }; url?: string; lineNumber?: number };
  entry?: { source: string; level: string; text: string; url?: string };
  requestId?: string;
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
  id?: number;
  result?: unknown;
  error?: { message: string };
}

interface Waiting {
  method: string;
  resolve: (result: never) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
}

/** How long a command may take: a page that is busy answers late, one that hangs never does. */
const COMMAND_MS = 10_000;

/**
 * Chrome's DevTools protocol over its two pipe ends (--remote-debugging-pipe): JSON messages, each ended by a NUL byte.
 * A pipe and not a port, so no other program on the Mac can drive the browser, and Chrome ends when quail does.
 */
export class CdpPipe {
  private last = 0;
  private waiting = new Map<number, Waiting>();
  private ended?: BrowserError;
  private text = '';

  constructor(
    private out: Writable,
    input: Readable,
    private onEvent: (e: CdpEvent) => void,
  ) {
    const utf8 = new StringDecoder('utf8');
    input.on('data', (chunk: Buffer) => this.take(utf8.write(chunk)));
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

  private take(text: string): void {
    const parts = (this.text + text).split('\0');
    this.text = parts.pop() ?? '';
    for (const part of parts) this.receive(JSON.parse(part));
  }

  private receive(message: Reply & CdpEvent): void {
    if (message.id === undefined) {
      if (!this.ended) this.onEvent(message);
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
