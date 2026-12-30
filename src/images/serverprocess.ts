import { request as httpRequest } from 'node:http';
import { connect } from 'node:net';
import type { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { spawnGuarded } from '../sandbox';
import { lastReason, plainReason } from './quotes';

/** One `sd-server` that was started: whether it listens yet, what it says, why it ended, and a request to it. */

/** Where the steps to get the server and the model are. */
export const GUIDE = 'docs/guide/pictures.md has the steps';

/** What quail uses of a server's process. */
export interface ServerProcess {
  readonly stdout: Readable;
  readonly stderr: Readable;
  /** Ends it at once. */
  kill(): void;
  /** Calls `then` once it has ended and all it said has been read. */
  onEnded(then: () => void): void;
  /** Calls `then` when the system could not start it. */
  onStartError(then: (error: Error) => void): void;
}

/** Starts the server. The tests hand in their own (test/fake-sd.ts). */
export type SpawnServer = (
  command: string,
  args: string[],
  options: { env: NodeJS.ProcessEnv; cwd: string },
) => ServerProcess;

/**
 * Starts the real one. It doesn't keep a quail that has finished from ending, and it ends with a quail that crashes or
 * is killed, which stops nothing itself (spawnGuarded): it can hold 10 GB.
 */
export const spawnServer: SpawnServer = (command, args, options) => {
  const { child, group, onEnded } = spawnGuarded(command, args, options);
  child.unref();
  // One that ends by itself, while quail lives: its guard has nothing left to guard, and neither may what it started.
  child.on('exit', () => group?.stop());
  for (const stream of [child.stdout, child.stderr]) (stream as Readable & { unref?(): void }).unref?.();
  return {
    stdout: child.stdout,
    stderr: child.stderr,
    kill: () => {
      child.kill('SIGKILL');
      // The setting may name a script that starts the server: what that started ends too.
      group?.stop();
    },
    onEnded,
    onStartError: (then) => void child.on('error', then),
  };
};

/** What helps when a drawing fails for memory, which is the usual reason. */
export const FREE_MEMORY = 'Close other models or programs that use a lot of memory, then try again.';

/** Why there is no server when the system refused to start the program, for the reason `code`. */
export const notStarted = (code: string) => `The picture server could not be started: ${code}. ${GUIDE}.`;

/** Whether something takes connections at `socketPath`. */
export const takesConnections = (socketPath: string): Promise<boolean> =>
  new Promise((resolve) => {
    const socket = connect(socketPath);
    socket.once('error', () => resolve(false));
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
  });

/** The server listens before it loads the model, a second or two after its start, but later on a Mac that is starved. */
const START_LIMIT_MS = 2 * 60_000;
const START_LOOK_MS = 50;

/** How much of the server's output is kept, in characters, to say why it died. */
const TAIL_LENGTH = 2048;

export class RunningServer {
  /** Settles once its socket takes connections, and rejects with a sentence when it never will. */
  readonly ready: Promise<void>;
  /** Settles when it has ended, by itself or not. */
  readonly closed: Promise<void>;
  isReady = false;
  isClosed = false;
  /** Ended by quail, so its last words explain nothing. */
  isStopped = false;
  /** The words of the last drawing it was asked for: no error may repeat them. `takesOn` sets them. */
  prompt = '';
  /** How many requests wait for an answer. */
  asked = 0;
  private tail = '';
  /** Why the system didn't start it. */
  private startError?: string;

  constructor(
    private readonly process: ServerProcess,
    readonly socketPath: string,
  ) {
    this.closed = new Promise((resolve) => {
      const end = () => {
        this.isClosed = true;
        resolve();
      };
      process.onEnded(end);
      process.onStartError((e) => {
        this.startError = (e as NodeJS.ErrnoException).code ?? e.message;
        end();
      });
    });
    for (const stream of [process.stdout, process.stderr])
      stream.on('data', (chunk: Buffer) => {
        this.tail = (this.tail + chunk.toString('utf8')).slice(-TAIL_LENGTH);
      });
    this.ready = this.untilListening();
    this.ready.catch(() => {}); // whoever waits for it hears of it
  }

  /** Notes that it is asked for a drawing of `prompt`. What it said before may quote an earlier one, and is dropped. */
  takesOn(prompt: string): void {
    this.prompt = prompt;
    this.tail = '';
  }

  /** Ends it now, whatever it does: it has nothing to save. */
  kill(): void {
    this.isStopped = true;
    this.process.kill();
  }

  /** Why it gives no more answers, and what to do. */
  whyEnded(): string {
    if (this.isStopped) return 'The picture server was stopped. Try again.';
    if (this.startError) return notStarted(this.startError);
    const words = lastReason(this.tail, this.prompt);
    const reason = words ? `: ${words}` : '';
    return this.isReady
      ? `The picture server stopped${reason}. ${FREE_MEMORY}`
      : `The picture server did not start${reason}. ${GUIDE}.`;
  }

  private async untilListening(): Promise<void> {
    const limit = performance.now() + START_LIMIT_MS;
    while (!(await takesConnections(this.socketPath))) {
      if (this.isClosed || this.isStopped) throw new Error(this.whyEnded());
      if (performance.now() > limit) throw new Error(`The picture server did not start within two minutes. ${GUIDE}.`);
      await delay(START_LOOK_MS);
    }
    this.isReady = true;
  }
}

/** Room for a job with its picture in base64, and far more than any other answer. */
const MAX_ANSWER_BYTES = 64 * 1024 * 1024;

export interface Answer {
  status: number;
  text: string;
}

/** One request over the socket. It has no time limit: the caller stops it with `signal`. */
export function send(
  socketPath: string,
  method: 'GET' | 'POST',
  path: string,
  body: unknown,
  signal?: AbortSignal,
): Promise<Answer> {
  const sent = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
  const headers = sent && { 'content-type': 'application/json', 'content-length': sent.length };
  return new Promise((resolve, reject) => {
    // A connection for each request: a kept one may be closed by the server just as the next request goes out.
    const req = httpRequest({ socketPath, method, path, headers, signal, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_ANSWER_BYTES) req.destroy(new Error('its answer is too large'));
        else chunks.push(chunk);
      });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(sent);
  });
}

function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** The reason in an answer that is a refusal. */
function refusalReason(answer: unknown): string {
  const { error, message } = (answer ?? {}) as { error?: unknown; message?: unknown };
  const inError = typeof error === 'object' ? (error as { message?: unknown } | null)?.message : error;
  return [inError, message].find((text): text is string => typeof text === 'string') ?? '';
}

/** The server said no, so it did nothing. */
export class Refusal extends Error {}

/** What the server made of a request, or an error that says why it did nothing. */
export function contentOf({ status, text }: Answer, prompt: string): unknown {
  const content = parsed(text);
  if (status >= 400) {
    const reason = plainReason(refusalReason(content), prompt);
    throw new Refusal(`The picture server refused the drawing (${status})${reason ? `: ${reason}` : ''}.`);
  }
  if (content === undefined) throw new Error("The picture server gave an answer quail can't read. Try again.");
  return content;
}
