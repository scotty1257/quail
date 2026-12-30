import pkg from '../../package.json';
import type { SessionHub } from './hub';
import { CAPABILITIES, type Capability, decodeFrame, type Frame, MAX_FRAME_BYTES, PROTOCOL } from './protocol';

/** Invalid frames a channel may send before it is closed: a client with a bug gets told, a fuzzer gets cut off. */
export const MAX_INVALID_FRAMES = 5;

/** How often an idle channel checks its sign-in is still good (each request checks too). */
const SIGN_IN_CHECK_MS = 30_000;

/**
 * What the hub tells attached clients by itself: what runs, what is saved, that the assistant's rows changed, and how
 * far a picture is (the app's own windows). One that has not said hello yet is told nothing.
 */
const TOLD_UNASKED: ReadonlySet<Frame['kind']> = new Set(['live', 'saved', 'assistant', 'pictures']);

/** What a hub has to say itself that it offers. */
const HUB_SAYS: ReadonlySet<Capability> = new Set(['voice', 'assistant', 'pictures']);

/**
 * What the frame loop needs from a transport: text in, text out, and a way to hang up. A browser WebSocket and an
 * Electron MessagePort both fit, so the hello, the size limit and the invalid-frame cut-off are one piece of code.
 * `isBinary` is set by transports that can tell (a WebSocket): binary is refused, since frames are JSON text.
 *
 * `postBinary` goes the other way only: engine → client, for the one binary message there is (the 3D part after a
 * viewer.mesh reply). A transport offers it with `maxBinaryBytes`, the most it carries in one message; one without
 * both never gets a binary message.
 */
export interface FramePort {
  post(text: string): void;
  onMessage(fn: (text: string, isBinary?: boolean) => void): void;
  onClose(fn: () => void): void;
  close(reason?: string): void;
  postBinary?(bytes: Uint8Array): void;
  maxBinaryBytes?: number;
}

/**
 * Serves one port as one hub client. It speaks the desktop protocol exactly as the Mac helper does over stdio: hello
 * first, then requests, each line decoded by decodeFrame, so the size limit and the strict schemas apply to every
 * transport. `hub` is anything that attaches clients: the session hub, or the terminal's viewer-only server
 * (src/web/termviewer.ts), which serves only the viewer's methods. The client's conversations keep running when the
 * port closes. `operator` is the transport's claim that this client is the machine's owner (the desktop app's own
 * windows), `signIn` names the sign-in it came with, and `fresh` says whether its owner confirmed lately that it is
 * them (HubClientOptions); none of them is read from a frame. The ready
 * frame's capabilities are the hub's own when it says them. `signedIn` is asked before each request and every 30
 * seconds; once it says no the port closes. With no `signedIn` there is no check.
 */
export function serveChannel(
  port: FramePort,
  hub: Pick<SessionHub, 'attach'> & Partial<Pick<SessionHub, 'capabilities' | 'instance'>>,
  o: { operator: boolean; signIn?: string; fresh?: () => boolean; signedIn?: () => boolean },
): void {
  let helloSeen = false;
  const signedOut = () => {
    if (!o.signedIn || o.signedIn()) return false;
    port.close('Signed out.');
    return true;
  };
  const recheck = o.signedIn ? setInterval(signedOut, SIGN_IN_CHECK_MS) : undefined;
  recheck?.unref?.();
  let invalidCount = 0;
  const send = (frame: Frame) => {
    if (!helloSeen && TOLD_UNASKED.has(frame.kind)) return;
    port.post(JSON.stringify(frame));
  };
  const binary =
    port.postBinary && port.maxBinaryBytes !== undefined
      ? { sendBinary: (bytes: Uint8Array) => port.postBinary?.(bytes), maxBinaryBytes: port.maxBinaryBytes }
      : {};
  const conn = hub.attach({ send, ...binary }, { operator: o.operator, signIn: o.signIn, fresh: o.fresh });

  const refuse = (message: string, requestId?: string, code: 'invalid' | 'tooLarge' = 'invalid') => {
    invalidCount += 1;
    if (requestId) send({ kind: 'reply', requestId, ok: false, error: { code, message } });
    else send({ kind: 'log', level: 'warn', text: message });
    if (invalidCount >= MAX_INVALID_FRAMES) port.close('Too many invalid frames.');
  };

  port.onMessage((text, isBinary) => {
    if (isBinary) return refuse('Frames are JSON text, not binary.');
    const decoded = decodeFrame(text);
    if (!decoded.ok) {
      if (decoded.code === 'incompatible' && !helloSeen) {
        send({ kind: 'reject', error: { code: 'incompatible', message: decoded.message } });
        return port.close('Incompatible protocol.');
      }
      return refuse(decoded.message, requestIdOf(text), decoded.code === 'tooLarge' ? 'tooLarge' : 'invalid');
    }
    if (signedOut()) return;
    const frame = decoded.frame;
    if (frame.kind === 'hello') {
      if (helloSeen) return send({ kind: 'log', level: 'warn', text: 'A second hello is ignored.' });
      helloSeen = true;
      return send({
        kind: 'ready',
        protocol: { major: PROTOCOL.major, minor: PROTOCOL.minor },
        engine: { version: pkg.version, ...(hub.instance === undefined ? {} : { instance: hub.instance }) },
        // The session hub says what it offers this client (`voice` only where speech works); anything else has none of
        // these.
        capabilities: hub.capabilities?.({ operator: o.operator }) ?? CAPABILITIES.filter((c) => !HUB_SAYS.has(c)),
        limits: { maxFrameBytes: MAX_FRAME_BYTES },
      });
    }
    if (frame.kind !== 'request') return refuse(`The server does not take a ${frame.kind} frame from a client.`);
    if (!helloSeen) {
      return send({
        kind: 'reply',
        requestId: frame.requestId,
        ok: false,
        error: { code: 'invalid', message: 'Send hello before any request.' },
      });
    }
    void conn.handle(frame);
  });
  port.onClose(() => {
    if (recheck) clearInterval(recheck);
    conn.detach();
  });
}

/** The request id of a frame that failed to decode, when it has a usable one, so the error can answer it. */
function requestIdOf(text: string): string | undefined {
  try {
    const json = JSON.parse(text) as { requestId?: unknown };
    const id = json?.requestId;
    return typeof id === 'string' && id.length > 0 && id.length <= 64 ? id : undefined;
  } catch {
    return undefined;
  }
}
