import { Writable } from 'node:stream';
import { format } from 'node:util';
import pkg from '../../package.json';
import { loadConfig } from '../config';
import { closeDb } from '../store/db';
import { SessionHost } from './host';
import { type Frame, HELPER_CAPABILITIES, MAX_FRAME_BYTES, PROTOCOL } from './protocol';
import { FrameTransport } from './transport';

/**
 * How long shutdown may take before the helper exits anyway. The timer is ref'd on purpose: an unref'd timer would
 * not keep the process alive while a closing promise is still pending, and the process would exit with code 0 when
 * the app asked for 1.
 */
const SHUTDOWN_GUARD_MS = 5_000;

/** The original stdout write, with the callback form the transport's Writable relies on. */
type ProtocolWrite = (chunk: string, cb: (err?: Error | null) => void) => boolean;

/**
 * The helper's entry point, the file the Mac app spawns as `node dist/desktop-helper.js`. Stdout carries protocol
 * frames only, one JSON object per line, so anything the engine prints must go to stderr. The app reads stdout as
 * frames and refuses a stray line, so this is the one place that owns the process's standard streams.
 */
export function main(): void {
  // Bound before silenceStdout replaces stdout's write: this is the one path frames take to the pipe.
  const writeProtocol = process.stdout.write.bind(process.stdout) as ProtocolWrite;
  silenceStdout();
  const protocolOut = protocolOutput(writeProtocol);

  const config = loadConfig();
  let helloSeen = false;
  let stopping: Promise<void> | undefined;

  const host = new SessionHost({ config, send: (frame) => transport.send(frame) });

  // Once only: the app's stdin ending and a SIGTERM can both arrive, and the second must not exit the process early.
  const shutdown = (code: 0 | 1): void => {
    if (stopping !== undefined) return;
    stopping = closeEverything(code, host, () => transport.close());
  };

  const transport = new FrameTransport({
    input: process.stdin,
    output: protocolOut,
    onFrame: (frame) => {
      if (frame.kind === 'hello') {
        if (helloSeen) return warn(transport, 'A second hello is ignored: the session already said hello.');
        helloSeen = true;
        return transport.send(readyFrame());
      }
      if (!helloSeen && frame.kind === 'request') {
        return transport.send({
          kind: 'reply',
          requestId: frame.requestId,
          ok: false,
          error: { code: 'invalid', message: 'Send hello before any request.' },
        });
      }
      if (frame.kind === 'request') {
        void host.handle(frame);
        return;
      }
      warn(transport, `The helper does not handle a ${frame.kind} frame from the app.`);
    },
    onError: (e) => {
      if (e.code === 'incompatible' && !helloSeen) {
        transport.send({ kind: 'reject', error: { code: 'incompatible', message: e.message } });
        shutdown(1);
        return;
      }
      warn(transport, e.message);
    },
    onClose: () => shutdown(0),
  });

  for (const signal of ['SIGTERM', 'SIGHUP'] as const) {
    process.on(signal, () => shutdown(0));
  }
}

/** Sends everything the console and stdout prints to stderr, so the engine's output can't corrupt the frames. */
function silenceStdout(): void {
  const toStderr = (...args: unknown[]) => {
    process.stderr.write(`${format(...args)}\n`);
  };
  console.log = toStderr;
  console.info = toStderr;
  console.warn = toStderr;
  console.error = toStderr;
  console.debug = toStderr;
  process.stdout.write = ((chunk: unknown, ...rest: unknown[]) =>
    (process.stderr.write as (...a: unknown[]) => boolean)(chunk, ...rest)) as typeof process.stdout.write;
}

/**
 * A Writable for the transport that writes to the real stdout. `writeProtocol` is the original write, saved before
 * silenceStdout replaced it, so the frames reach the pipe while stray output goes to stderr. A write error from the
 * pipe is passed on to the transport, which treats it as the app having gone.
 */
function protocolOutput(writeProtocol: ProtocolWrite): Writable {
  // The stdout stream also emits the error; the transport's listener on this wrapper handles it, so the stream's own
  // error event must not be unhandled.
  process.stdout.on('error', () => {});
  return new Writable({
    write(chunk: Buffer | string, _encoding, callback) {
      writeProtocol(chunk.toString(), (err) => callback(err ?? null));
    },
  });
}

function readyFrame(): Frame {
  return {
    kind: 'ready',
    protocol: { major: PROTOCOL.major, minor: PROTOCOL.minor },
    engine: { version: pkg.version },
    capabilities: [...HELPER_CAPABILITIES],
    limits: { maxFrameBytes: MAX_FRAME_BYTES },
  };
}

function warn(transport: FrameTransport, text: string): void {
  transport.send({ kind: 'log', level: 'warn', text });
}

/**
 * Stops the session and the database, then exits with `code`. Each step is attempted even when an earlier one fails,
 * so a broken session can't keep the database open.
 */
async function closeEverything(code: 0 | 1, host: SessionHost, closeTransport: () => Promise<void>): Promise<void> {
  const guard = setTimeout(() => process.exit(code), SHUTDOWN_GUARD_MS);
  try {
    await host.closeAll();
  } catch (e) {
    process.stderr.write(`The helper could not close the session: ${messageOf(e)}\n`);
  }
  try {
    closeDb();
  } catch (e) {
    process.stderr.write(`The helper could not close the database: ${messageOf(e)}\n`);
  }
  await closeTransport();
  clearTimeout(guard);
  process.exit(code);
}

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

main();
