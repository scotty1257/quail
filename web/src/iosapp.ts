/**
 * The bridge to the iPhone app (ios/): the app shows quail web's page in a web view and registers a message handler
 * named `quailApp`. Its presence is how the page knows it runs in the app. All the page says over it is that it is
 * signed out, since the passkey button can't work in that web view and the app has a sign-in of its own.
 */

export interface AppBridge {
  postMessage(message: { kind: 'signedOut' }): void;
}

/** The bridge when the page runs in the iPhone app, undefined in a browser. */
export function appBridge(): AppBridge | undefined {
  return (globalThis as { webkit?: { messageHandlers?: { quailApp?: AppBridge } } }).webkit?.messageHandlers?.quailApp;
}

/** Tells the app the page is signed out. False when nothing heard it, so the page offers its own sign-in instead. */
export function tellAppSignedOut(bridge: AppBridge | undefined): boolean {
  if (!bridge) return false;
  try {
    bridge.postMessage({ kind: 'signedOut' });
    return true;
  } catch {
    return false;
  }
}
