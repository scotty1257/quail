import { afterEach, describe, expect, it, vi } from 'vitest';
import { appBridge, tellAppSignedOut } from '../web/src/iosapp';

afterEach(() => vi.unstubAllGlobals());

describe('the bridge to the iPhone app', () => {
  it('is absent in a plain browser, and the message handler named quailApp inside the app', () => {
    expect(appBridge()).toBeUndefined();
    vi.stubGlobal('webkit', { messageHandlers: {} });
    expect(appBridge()).toBeUndefined();
    const quailApp = { postMessage: () => {} };
    vi.stubGlobal('webkit', { messageHandlers: { quailApp } });
    expect(appBridge()).toBe(quailApp);
  });

  it('tells the app the page is signed out, once per call', () => {
    const postMessage = vi.fn();
    expect(tellAppSignedOut(undefined)).toBe(false);
    expect(tellAppSignedOut({ postMessage })).toBe(true);
    expect(postMessage.mock.calls).toEqual([[{ kind: 'signedOut' }]]);
  });

  it('says it told nobody when the post fails, so the page keeps its own sign-in', () => {
    const postMessage = () => {
      throw new Error('The handler is gone.');
    };
    expect(tellAppSignedOut({ postMessage })).toBe(false);
  });
});
