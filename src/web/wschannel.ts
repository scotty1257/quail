import type WebSocket from 'ws';
import { type FramePort, MAX_INVALID_FRAMES, serveChannel } from '../engine/channel';
import type { SessionHub } from '../engine/hub';

export { MAX_INVALID_FRAMES };

/** WebSocket close code for a policy violation (RFC 6455 §7.4.1). */
const POLICY_VIOLATION = 1008;

/**
 * The largest 3D part sent to a browser in one binary message. A WebSocket message has no size limit of its own
 * going out (the 2 MiB maxPayload in server.ts bounds what a browser sends), but the whole message sits in the
 * engine's send buffer and then in the tab's memory before it is drawn, and on quail web it crosses the internet.
 * 64 MiB is about a million triangles, more than the parts the owner opens, and keeps one fetch from pinning hundreds
 * of megabytes on the Fly machine. A bigger part is refused in words that name this limit; it is never chunked.
 */
export const WS_MAX_BINARY_BYTES = 64 * 1024 * 1024;

/**
 * Serves one browser socket as one hub client: an adapter onto serveChannel, which holds the frame loop the desktop
 * app's message ports share. A browser is never an operator, so machine settings stay refused. `signedIn` is asked
 * before each request and every 30 seconds; once it says no, the socket closes with 1008. `signIn` names the sign-in
 * the socket was opened with, which tells one browser from another. `fresh` is asked at each request: whether the owner
 * behind that sign-in confirmed with their passkey in the last five minutes. Without it nobody ever has. Binary
 * messages from the browser are refused as invalid frames; the engine sends one only for a 3D part the browser asked
 * for. `hub` is the session hub, or the terminal's viewer-only server (src/web/termviewer.ts).
 */
export function serveSocket(
  ws: WebSocket,
  hub: Pick<SessionHub, 'attach'> & Partial<Pick<SessionHub, 'capabilities'>>,
  signedIn: () => boolean = () => true,
  signIn?: string,
  fresh: () => boolean = () => false,
): void {
  const port: FramePort = {
    post: (text) => {
      if (ws.readyState === ws.OPEN) ws.send(text);
    },
    postBinary: (bytes) => {
      if (ws.readyState === ws.OPEN) ws.send(bytes, { binary: true });
    },
    maxBinaryBytes: WS_MAX_BINARY_BYTES,
    onMessage: (fn) => ws.on('message', (data, isBinary) => fn(isBinary ? '' : String(data), isBinary)),
    onClose: (fn) => {
      ws.on('close', fn);
      ws.on('error', fn);
    },
    close: (reason) => ws.close(POLICY_VIOLATION, reason),
  };
  serveChannel(port, hub, { operator: false, signIn, signedIn, fresh });
}
