import type { WebSocketLike } from './connection';
import { type DesktopBridge, PORT_CLOSED_MESSAGE, PORT_MESSAGE } from './desktop';

/**
 * A WebSocket stand-in over the MessagePort the app's main process gives the window, so `Connection` runs the same
 * protocol in the app as it does against quail web. Each call asks for a new port, which is how a reconnect gets a
 * fresh one after the engine restarted. The port arrives as a window message; 'quail:port-closed' means the engine
 * exited (a renderer's port can't be relied on to say so), so it reports a close, as a dropped socket would.
 */
export function portSocket(
  bridge: Pick<DesktopBridge, 'requestPort'>,
  target: Pick<Window, 'addEventListener' | 'removeEventListener'> = window,
  origin: string = location.origin,
): WebSocketLike {
  let port: MessagePort | undefined;
  const socket: WebSocketLike = {
    send: (data) => port?.postMessage(data),
    close: () => {
      target.removeEventListener('message', onWindowMessage);
      port?.close();
      port = undefined;
    },
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
  };

  function onWindowMessage(ev: MessageEvent): void {
    // The port is the page's only path to an operator-trust engine: only the preload's own message, from this window
    // and this origin, counts. Anything else that can post to the page is ignored, as Electron's guide for this
    // hand-off says.
    if (ev.source !== target || ev.origin !== origin) return;
    if (ev.data === PORT_CLOSED_MESSAGE) {
      socket.close();
      socket.onclose?.({ code: 1006 });
      return;
    }
    if (ev.data !== PORT_MESSAGE || port) return;
    const arrived = ev.ports[0];
    if (!arrived) return;
    // Keep listening: 'quail:port-closed' still has to reach this socket. Holding a port makes it ignore later ports.
    port = arrived;
    // Text frames, and the one binary message (the 3D part after viewer.mesh), which arrives as an ArrayBuffer.
    port.onmessage = (m) => socket.onmessage?.({ data: m.data });
    port.start();
    socket.onopen?.();
  }

  target.addEventListener('message', onWindowMessage);
  bridge.requestPort();
  return socket;
}
