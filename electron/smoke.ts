import type { FramePort } from '../src/engine/channel';
import { PROTOCOL } from '../src/engine/protocol/version';
import type { MainPortLike } from './engine-core';
import type { TerminalManager, TerminalPort } from './terminal';

/**
 * The desktop app's smoke mode (QUAIL_DESKTOP_SMOKE=1, run by scripts/desktop-smoke.mjs): the main process opens no
 * window, takes one port to the engine itself and runs one chat turn through it, as a window's page would. It checks
 * the packaged app end to end: the engine starts in its utility process, finds its packages and reaches the model.
 * No import from the `electron` package, so vitest drives it against a real engine.
 */

/** What the smoke run asks the model. */
export const SMOKE_PROMPT = 'Say OK.';

/** How long the whole run may wait for the next step: an engine's first start and a turn on the fake server. */
const SMOKE_TIMEOUT_MS = 60_000;

const OPEN_ID = 'smoke-open';
const SUBMIT_ID = 'smoke-submit';

export type SmokeResult = { ok: true } | { ok: false; reason: string };

/** The part of a FramePort the smoke run uses: the client's end of a window's channel. */
export type SmokePort = Pick<FramePort, 'post' | 'onMessage' | 'onClose'>;

export interface SmokeOptions {
  /** The folder the chat opens in: the home folder in the app. */
  cwd: string;
  /** The app's version, for the hello. */
  version: string;
  timeoutMs?: number;
}

/**
 * Says hello, opens a chat in `cwd`, sends SMOKE_PROMPT and waits for the turn to end. Ok only when it ends `done`
 * with a reply from the model; otherwise the reason says what went wrong, or what the run was waiting for when the
 * channel closed or nothing came.
 */
export function smokeTurn(port: SmokePort, o: SmokeOptions): Promise<SmokeResult> {
  const timeoutMs = o.timeoutMs ?? SMOKE_TIMEOUT_MS;
  return new Promise((resolve) => {
    let waitingFor = 'the answer to hello';
    let sessionId: string | undefined;
    let replied = false;
    let lastNotice: string | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let done = false;

    const finish = (result: SmokeResult) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(result);
    };
    const fail = (reason: string) => finish({ ok: false, reason });
    const waitFor = (what: string) => {
      waitingFor = what;
      clearTimeout(timer);
      timer = setTimeout(
        () => fail(`nothing came for ${timeoutMs / 1000} seconds while Quail waited for ${waitingFor}`),
        timeoutMs,
      );
    };
    const send = (frame: Record<string, unknown>) => port.post(JSON.stringify(frame));
    const request = (requestId: string, method: string, params: Record<string, unknown>) =>
      send({ kind: 'request', requestId, method, params });

    const received = (frame: Frame) => {
      if (frame.kind === 'reject') return fail(`the engine refused the hello: ${messageOf(frame.error)}`);
      if (frame.kind === 'ready' && sessionId === undefined) {
        waitFor('a conversation to open');
        return request(OPEN_ID, 'session.open', { cwd: o.cwd, mode: 'chat' });
      }
      if (frame.kind === 'reply' && frame.requestId === OPEN_ID) {
        if (frame.ok !== true) return fail(`the engine could not open a conversation: ${messageOf(frame.error)}`);
        const id = (frame.result as { sessionId?: unknown } | undefined)?.sessionId;
        if (typeof id !== 'string') return fail('the engine opened a conversation without a session id');
        sessionId = id;
        waitFor('the turn to end');
        return request(SUBMIT_ID, 'turn.submit', { sessionId, text: SMOKE_PROMPT });
      }
      if (frame.kind === 'reply' && frame.requestId === SUBMIT_ID && frame.ok !== true)
        return fail(`the engine refused the message: ${messageOf(frame.error)}`);
      if (frame.kind !== 'event' || sessionId === undefined || frame.sessionId !== sessionId) return;
      waitFor(waitingFor);
      const event = frame.event as { type?: unknown; text?: unknown; message?: { content?: unknown } } | undefined;
      if (event?.type === 'notice' && typeof event.text === 'string') lastNotice = event.text;
      const content = event?.type === 'assistant' ? event.message?.content : undefined;
      if (typeof content === 'string' && content.trim()) replied = true;
      const controller = frame.controller as { kind?: unknown; outcome?: unknown } | undefined;
      if (controller?.kind !== 'turn.ended') return;
      if (controller.outcome !== 'done')
        return fail(`the turn ended with ${String(controller.outcome)}${lastNotice ? `: ${lastNotice}` : ''}`);
      finish(replied ? { ok: true } : { ok: false, reason: 'the turn ended without a reply from the model' });
    };

    port.onClose(() => fail(`the engine closed the channel while Quail waited for ${waitingFor}`));
    port.onMessage((text) => {
      const frame = parseFrame(text);
      if (frame) received(frame);
    });
    waitFor(waitingFor);
    send({
      kind: 'hello',
      protocol: { major: PROTOCOL.major, minor: PROTOCOL.minor },
      client: { name: 'quail desktop smoke', version: o.version },
      requires: ['hub'],
    });
  });
}

/** What the terminal step's shell prints. The command spells it with arithmetic, so its echo never matches. */
export const SMOKE_TERMINAL_OUTPUT = 'quail-smoke-42';
const SMOKE_TERMINAL_COMMAND = 'echo quail-smoke-$((40+2))\r';

/** The window id the terminal step opens its terminal under; no real window has id 0. */
const SMOKE_WINDOW = 0;

/**
 * The smoke run's terminal step: opens a terminal in `cwd` through `terminals` as a window would, types an `echo` on
 * the page's end of the channel and waits for its output, then ends the terminal as Quit does, since the app exits
 * next. It checks that node-pty loads in the packaged app and that its spawn-helper runs. `channel` makes a connected
 * pair of ports.
 */
export function smokeTerminal(
  terminals: TerminalManager,
  cwd: string,
  channel: () => { main: TerminalPort; page: TerminalPort },
  timeoutMs = SMOKE_TIMEOUT_MS,
): Promise<SmokeResult> {
  return new Promise((resolve) => {
    let page: TerminalPort | undefined;
    const opened = terminals.open(SMOKE_WINDOW, { cwd, cols: 80, rows: 24 }, [cwd], () => {
      const pair = channel();
      page = pair.page;
      return pair.main;
    });
    if (!opened.ok || !page)
      return resolve({ ok: false, reason: opened.ok ? 'the terminal had no port' : opened.error });
    let output = '';
    let done = false;
    const finish = (result: SmokeResult) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      void terminals.endAll().then(() => resolve(result));
    };
    const timer = setTimeout(
      () =>
        finish({
          ok: false,
          reason: `the terminal printed no ${SMOKE_TERMINAL_OUTPUT} in ${timeoutMs / 1000} seconds`,
        }),
      timeoutMs,
    );
    page.onMessage((data) => {
      if (typeof data === 'string') {
        output += data;
        if (output.includes(SMOKE_TERMINAL_OUTPUT)) finish({ ok: true });
      } else finish({ ok: false, reason: "the terminal's shell exited before it printed anything" });
    });
    page.post(SMOKE_TERMINAL_COMMAND);
  });
}

/** The one line the smoke script looks for on stdout. */
export function smokeLine(result: SmokeResult): string {
  return result.ok ? 'smoke: ok' : `smoke: ${result.reason}`;
}

/**
 * The main process's end of a channel as a SmokePort. Messages wait in a MessagePortMain until it is started, so it
 * starts once the run listens; anything but text arrives as an empty frame, which the run ignores.
 */
export function smokePortFrom(port: MainPortLike): SmokePort {
  return {
    post: (text) => port.postMessage(text),
    onMessage: (fn) => {
      port.on('message', (e) => fn(typeof e.data === 'string' ? e.data : ''));
      port.start();
    },
    onClose: (fn) => {
      port.on('close', fn);
    },
  };
}

type Frame = Record<string, unknown> & { kind?: unknown };

function parseFrame(text: string): Frame | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Frame) : undefined;
  } catch {
    return undefined;
  }
}

function messageOf(error: unknown): string {
  const message = (error as { message?: unknown } | undefined)?.message;
  return typeof message === 'string' ? message : 'no reason given';
}
