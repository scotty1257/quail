import { MessageChannel } from 'node:worker_threads';
import { describe, expect, it, vi } from 'vitest';
import { commandAction, type DesktopBridge, offlineText, PORT_CLOSED_MESSAGE, PORT_MESSAGE } from '../web/src/desktop';
import { portSocket } from '../web/src/portsocket';
import { desktopRoute } from '../web/src/router';

type Listener = (ev: { data: unknown; ports: unknown[] }) => void;

/** A window stand-in that records message listeners and lets a test deliver a message to them. */
function fakeWindow() {
  const listeners = new Set<Listener>();
  return {
    addEventListener: (_type: string, fn: Listener) => void listeners.add(fn),
    removeEventListener: (_type: string, fn: Listener) => void listeners.delete(fn),
    deliver: (data: unknown, ports: unknown[] = []) => {
      for (const fn of [...listeners]) fn({ data, ports });
    },
    count: () => listeners.size,
  };
}

const tick = () => new Promise((r) => setTimeout(r, 10));

describe('portSocket', () => {
  it('opens when the port arrives, carries frames both ways, and closes on quail:port-closed', async () => {
    const win = fakeWindow();
    const bridge = { requestPort: vi.fn() };
    // biome-ignore lint/suspicious/noExplicitAny: the fake window stands in for the parts of Window the socket uses
    const socket = portSocket(bridge, win as any);
    expect(bridge.requestPort).toHaveBeenCalledTimes(1);
    const opened = vi.fn();
    const messages: unknown[] = [];
    const closed = vi.fn();
    socket.onopen = opened;
    socket.onmessage = (ev) => messages.push(ev.data);
    socket.onclose = closed;

    const { port1, port2 } = new MessageChannel();
    const received: unknown[] = [];
    port1.on('message', (m) => received.push(m));
    win.deliver(PORT_MESSAGE, [port2]);
    expect(opened).toHaveBeenCalledTimes(1);

    socket.send('hello');
    port1.postMessage('ready');
    await tick();
    expect(received).toEqual(['hello']);
    expect(messages).toEqual(['ready']);

    win.deliver(PORT_CLOSED_MESSAGE);
    expect(closed).toHaveBeenCalledWith({ code: 1006 });
    expect(win.count()).toBe(0);
    port1.close();
  });

  it('a second portSocket asks for a new port', () => {
    const win = fakeWindow();
    const bridge = { requestPort: vi.fn() };
    // biome-ignore lint/suspicious/noExplicitAny: see above
    portSocket(bridge, win as any);
    // biome-ignore lint/suspicious/noExplicitAny: see above
    portSocket(bridge, win as any);
    expect(bridge.requestPort).toHaveBeenCalledTimes(2);
  });

  it('ignores other messages and stops listening once closed', () => {
    const win = fakeWindow();
    // biome-ignore lint/suspicious/noExplicitAny: see above
    const socket = portSocket({ requestPort: () => {} }, win as any);
    const opened = vi.fn();
    socket.onopen = opened;
    win.deliver('something else');
    expect(opened).not.toHaveBeenCalled();
    socket.close();
    expect(win.count()).toBe(0);
  });
});

describe('desktopRoute', () => {
  it('turns the sign-in pages into notFound and leaves the others', () => {
    for (const page of ['signin', 'enroll', 'approve'] as const) {
      expect(desktopRoute({ page })).toEqual({ page: 'notFound' });
    }
    expect(desktopRoute({ page: 'home' })).toEqual({ page: 'home' });
    expect(desktopRoute({ page: 'conversation', id: 'a' })).toEqual({ page: 'conversation', id: 'a' });
    expect(desktopRoute({ page: 'settings' })).toEqual({ page: 'settings' });
  });
});

describe('commandAction', () => {
  const pending = { decisionId: 'd1', choices: ['no', 'yes'] };
  const view = { sessionId: 's1', cwd: '/work/app', pending };

  it('stops the open conversation', () => {
    expect(commandAction({ kind: 'stop' }, view)).toEqual({ request: ['turn.interrupt', { sessionId: 's1' }] });
    expect(commandAction({ kind: 'stop' }, {})).toBeUndefined();
  });

  it('answers yes only when the approval offers it', () => {
    expect(commandAction({ kind: 'allowOnce' }, view)).toEqual({
      request: ['decision.answer', { sessionId: 's1', decisionId: 'd1', answer: 'yes' }],
    });
    expect(commandAction({ kind: 'allowOnce' }, { ...view, pending: { decisionId: 'd1', choices: ['no'] } })).toBe(
      undefined,
    );
    expect(commandAction({ kind: 'allowOnce' }, { ...view, pending: undefined })).toBeUndefined();
  });

  it('declines an unanswered approval', () => {
    expect(commandAction({ kind: 'decline' }, view)).toEqual({
      request: ['decision.answer', { sessionId: 's1', decisionId: 'd1', answer: 'no' }],
    });
    expect(commandAction({ kind: 'decline' }, { sessionId: 's1' })).toBeUndefined();
  });

  it('reveals the folder, goes home, opens a folder and opens a conversation', () => {
    expect(commandAction({ kind: 'reveal' }, view)).toEqual({ reveal: '/work/app' });
    expect(commandAction({ kind: 'reveal' }, {})).toBeUndefined();
    expect(commandAction({ kind: 'newConversation' }, {})).toEqual({ go: { page: 'home' } });
    expect(commandAction({ kind: 'openFolder', path: '/x' }, {})).toEqual({ open: { cwd: '/x', mode: 'code' } });
    expect(commandAction({ kind: 'openFolder', path: '/x', mode: 'chat' }, {})).toEqual({
      open: { cwd: '/x', mode: 'chat' },
    });
    expect(commandAction({ kind: 'openConversation', sessionId: 'abc' }, {})).toEqual({
      go: { page: 'conversation', id: 'abc' },
    });
  });
});

describe('offlineText', () => {
  const stopped = 'quail stopped. Check config.toml.';
  it('says why the engine stopped when the app knows, and otherwise reconnects', () => {
    expect(offlineText({ failure: stopped })).toBe(stopped);
    expect(offlineText({})).toBe('Offline. Reconnecting…');
    expect(offlineText(undefined)).toBe('Offline. Reconnecting…');
    expect(offlineText({ failure: '' })).toBe('Offline. Reconnecting…');
  });
});

// Keeps the DesktopBridge import honest: the socket needs only requestPort.
const _bridgeShape: Pick<DesktopBridge, 'requestPort'> = { requestPort: () => {} };
void _bridgeShape;
