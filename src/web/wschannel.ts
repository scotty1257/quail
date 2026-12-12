import type WebSocket from 'ws';
import pkg from '../../package.json';
import type { SessionHub } from '../desktop/hub';
import { CAPABILITIES, decodeFrame, type Frame, MAX_FRAME_BYTES, PROTOCOL } from '../desktop/protocol';

/** Invalid frames a socket may send before it is closed: a client with a bug gets told, a fuzzer gets cut off. */
export const MAX_INVALID_FRAMES = 5;

/** How often an idle socket checks its sign-in is still good (each request checks too). */
const SIGN_IN_CHECK_MS = 30_000;

/** WebSocket close code for a policy violation (RFC 6455 §7.4.1). */
const POLICY_VIOLATION = 1008;

/**
 * Serves one browser socket as one hub client. It speaks the desktop protocol exactly as the Mac helper does over
 * stdio: hello first, then requests, each line decoded by decodeFrame, so the size limit and the strict schemas
 * apply to the browser too. The socket's conversations keep running when it closes. `signedIn` is asked before each
 * request and every 30 seconds; once it says no, the socket closes with 1008.
 */
export function serveSocket(ws: WebSocket, hub: SessionHub, signedIn: () => boolean = () => true): void {
  let helloSeen = false;
  const signedOut = () => {
    if (signedIn()) return false;
    ws.close(POLICY_VIOLATION, 'Signed out.');
    return true;
  };
  const recheck = setInterval(signedOut, SIGN_IN_CHECK_MS);
  recheck.unref?.();
  let invalidCount = 0;
  const send = (frame: Frame) => {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(frame));
  };
  const conn = hub.attach({ send });

  const refuse = (message: string, requestId?: string, code: 'invalid' | 'tooLarge' = 'invalid') => {
    invalidCount += 1;
    if (requestId) send({ kind: 'reply', requestId, ok: false, error: { code, message } });
    else send({ kind: 'log', level: 'warn', text: message });
    if (invalidCount >= MAX_INVALID_FRAMES) ws.close(POLICY_VIOLATION, 'Too many invalid frames.');
  };

  ws.on('message', (data, isBinary) => {
    if (isBinary) return refuse('Frames are JSON text, not binary.');
    const text = String(data);
    const decoded = decodeFrame(text);
    if (!decoded.ok) {
      if (decoded.code === 'incompatible' && !helloSeen) {
        send({ kind: 'reject', error: { code: 'incompatible', message: decoded.message } });
        return ws.close(POLICY_VIOLATION, 'Incompatible protocol.');
      }
      return refuse(decoded.message, requestIdOf(text), decoded.code === 'tooLarge' ? 'tooLarge' : 'invalid');
    }
    const frame = decoded.frame;
    if (frame.kind === 'hello') {
      if (helloSeen) return send({ kind: 'log', level: 'warn', text: 'A second hello is ignored.' });
      helloSeen = true;
      return send({
        kind: 'ready',
        protocol: { major: PROTOCOL.major, minor: PROTOCOL.minor },
        engine: { version: pkg.version },
        capabilities: [...CAPABILITIES],
        limits: { maxFrameBytes: MAX_FRAME_BYTES },
      });
    }
    if (signedOut()) return;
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
  ws.on('close', () => {
    clearInterval(recheck);
    conn.detach();
  });
  ws.on('error', () => {
    clearInterval(recheck);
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
