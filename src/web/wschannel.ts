import type WebSocket from 'ws';
import { type FramePort, MAX_INVALID_FRAMES, serveChannel } from '../desktop/channel';
import type { SessionHub } from '../desktop/hub';

export { MAX_INVALID_FRAMES };

/** WebSocket close code for a policy violation (RFC 6455 §7.4.1). */
const POLICY_VIOLATION = 1008;

/**
 * Serves one browser socket as one hub client: an adapter onto serveChannel, which holds the frame loop the desktop
 * app's message ports share. A browser is never an operator, so machine settings stay refused. `signedIn` is asked
 * before each request and every 30 seconds; once it says no, the socket closes with 1008. Binary messages are
 * refused as invalid frames.
 */
export function serveSocket(ws: WebSocket, hub: SessionHub, signedIn: () => boolean = () => true): void {
  const port: FramePort = {
    post: (text) => {
      if (ws.readyState === ws.OPEN) ws.send(text);
    },
    onMessage: (fn) => ws.on('message', (data, isBinary) => fn(isBinary ? '' : String(data), isBinary)),
    onClose: (fn) => {
      ws.on('close', fn);
      ws.on('error', fn);
    },
    close: (reason) => ws.close(POLICY_VIOLATION, reason),
  };
  serveChannel(port, hub, { operator: false, signedIn });
}
