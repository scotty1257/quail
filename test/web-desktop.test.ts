import { MessageChannel } from 'node:worker_threads';
import { describe, expect, it, vi } from 'vitest';
import {
  commandAction,
  type DesktopBridge,
  markTitleBar,
  menuPressTime,
  offlineText,
  PORT_CLOSED_MESSAGE,
  PORT_MESSAGE,
  recordsFolder,
  runCommand,
  stateTeller,
  type WindowState,
  windowView,
} from '../web/src/desktop';
import { portSocket } from '../web/src/portsocket';
import { desktopRoute } from '../web/src/router';

type Listener = (ev: { data: unknown; ports: unknown[]; source: unknown; origin: string }) => void;

const ORIGIN = 'quail://app';

/** A window stand-in that records message listeners and lets a test deliver a message to them. */
function fakeWindow() {
  const listeners = new Set<Listener>();
  const api = {
    addEventListener: (_type: string, fn: Listener) => void listeners.add(fn),
    removeEventListener: (_type: string, fn: Listener) => void listeners.delete(fn),
    deliver: (data: unknown, ports: unknown[] = [], from: { source?: unknown; origin?: string } = {}) => {
      const source = 'source' in from ? from.source : api;
      for (const fn of [...listeners]) fn({ data, ports, source, origin: from.origin ?? ORIGIN });
    },
    count: () => listeners.size,
  };
  return api;
}

const tick = () => new Promise((r) => setTimeout(r, 10));

describe('portSocket', () => {
  it('opens when the port arrives, carries frames both ways, and closes on quail:port-closed', async () => {
    const win = fakeWindow();
    const bridge = { requestPort: vi.fn() };
    // biome-ignore lint/suspicious/noExplicitAny: the fake window stands in for the parts of Window the socket uses
    const socket = portSocket(bridge, win as any, ORIGIN);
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
    portSocket(bridge, win as any, ORIGIN);
    // biome-ignore lint/suspicious/noExplicitAny: see above
    portSocket(bridge, win as any, ORIGIN);
    expect(bridge.requestPort).toHaveBeenCalledTimes(2);
  });

  it('ignores other messages and stops listening once closed', () => {
    const win = fakeWindow();
    // biome-ignore lint/suspicious/noExplicitAny: see above
    const socket = portSocket({ requestPort: () => {} }, win as any, ORIGIN);
    const opened = vi.fn();
    socket.onopen = opened;
    win.deliver('something else');
    expect(opened).not.toHaveBeenCalled();
    socket.close();
    expect(win.count()).toBe(0);
  });
});

describe('portSocket senders', () => {
  const refusals: [string, { source?: unknown; origin?: string }][] = [
    ['another window', { source: {} }],
    ['no source', { source: null }],
    ['another origin', { origin: 'https://evil.example' }],
    // A mockup's script posting the preload's message to its parent, from its sandboxed frame.
    ['a mockup frame', { source: { postMessage: () => {} }, origin: 'null' }],
  ];
  for (const [name, from] of refusals) {
    it(`ignores a port and a close from ${name}`, () => {
      const win = fakeWindow();
      // biome-ignore lint/suspicious/noExplicitAny: see above
      const socket = portSocket({ requestPort: () => {} }, win as any, ORIGIN);
      const opened = vi.fn();
      const closed = vi.fn();
      socket.onopen = opened;
      socket.onclose = closed;
      const { port1, port2 } = new MessageChannel();
      win.deliver(PORT_MESSAGE, [port2], from);
      win.deliver(PORT_CLOSED_MESSAGE, [], from);
      expect(opened).not.toHaveBeenCalled();
      expect(closed).not.toHaveBeenCalled();
      expect(win.count()).toBe(1);
      // The real port still gets through afterwards.
      win.deliver(PORT_MESSAGE, [port2]);
      expect(opened).toHaveBeenCalledTimes(1);
      port1.close();
    });
  }
});

describe('desktopRoute', () => {
  it('turns the sign-in pages into notFound and leaves the others', () => {
    for (const page of ['signin', 'enroll', 'approve', 'app-signin'] as const) {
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

  it('stops the open conversation, and a message that waits for its pictures', () => {
    const stop = { sessionId: 's1', turnId: 't2', generation: 'g' };
    expect(commandAction({ kind: 'stop' }, { ...view, stop })).toEqual({ stop, composer: 'stopSending' });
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

  it('never answers yes while the approval’s Edit or note form holds it, and still declines', () => {
    expect(commandAction({ kind: 'allowOnce' }, { ...view, allowHeld: true })).toBeUndefined();
    // Nor with a key still down from the call before, or pressed before this one could be read (allowFromMenu).
    expect(commandAction({ kind: 'allowOnce' }, { ...view, tooSoon: true })).toBeUndefined();
    expect(commandAction({ kind: 'decline' }, { ...view, tooSoon: true })).toBeDefined();
    expect(commandAction({ kind: 'decline' }, { ...view, allowHeld: true })).toBeDefined();
  });

  it('knows when the menu was used on the page’s own clock, however late it hears of it', () => {
    const clock = { page: 5000, wall: 1_800_000_000_000 };
    expect(menuPressTime(clock.wall, clock)).toBe(5000);
    expect(menuPressTime(clock.wall - 900, clock)).toBe(4100);
    // No time with it: all the page knows is when it came.
    expect(menuPressTime(undefined, clock)).toBe(5000);
  });

  it.each([
    ['text', '1800000000000'],
    ['nothing', null],
    ['not a number', Number.NaN],
    ['endless', Number.POSITIVE_INFINITY],
    ['a time to come', 1_800_000_000_500],
    ['a time on some other clock', 5000],
    ['from before the page was opened', 1_800_000_000_000 - 5001],
  ])('takes no time from the menu that is %s', (_what, at) => {
    expect(menuPressTime(at, { page: 5000, wall: 1_800_000_000_000 })).toBeUndefined();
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

  it('exports the open conversation with the command the composer would send, and nothing without one', () => {
    expect(commandAction({ kind: 'export', format: 'html' }, view)).toEqual({
      request: ['command.invoke', { sessionId: 's1', line: '/export html' }],
    });
    expect(commandAction({ kind: 'export', format: 'markdown' }, view)).toEqual({
      request: ['command.invoke', { sessionId: 's1', line: '/export' }],
    });
    expect(commandAction({ kind: 'export', format: 'html' }, {})).toBeUndefined();
  });

  it('routes to Settings in place, so the page keeps an unsent draft', () => {
    expect(commandAction({ kind: 'settings' }, {})).toEqual({ go: { page: 'settings' } });
    // The conversation view toggles its own panes: there is nothing to send.
    expect(commandAction({ kind: 'toggleTerminal' }, view)).toBeUndefined();
    expect(commandAction({ kind: 'toggleDiff' }, view)).toBeUndefined();
  });

  it("asks a page's message box to take the keyboard or the mic, and goes home from a page with none", () => {
    for (const page of ['home', 'conversation'] as const) {
      expect(commandAction({ kind: 'focusComposer' }, { page })).toEqual({ composer: 'focus' });
      expect(commandAction({ kind: 'toggleDictation' }, { page })).toEqual({ composer: 'dictate' });
    }
    for (const page of ['settings', 'sessions', 'projects', 'memory', 'extensions', undefined] as const) {
      expect(commandAction({ kind: 'focusComposer' }, { page })).toEqual({ go: { page: 'home' }, composer: 'focus' });
      expect(commandAction({ kind: 'toggleDictation' }, { page })).toEqual({
        go: { page: 'home' },
        composer: 'dictate',
      });
    }
  });
});

describe('the commands that move about', () => {
  const MOVES = ['back', 'forward', 'toggleSidebar', 'previousConversation', 'nextConversation', 'shortcuts'] as const;

  it('are the window’s own, or go to the conversation beside this one', () => {
    for (const kind of ['back', 'forward', 'toggleSidebar', 'shortcuts'] as const)
      expect(commandAction({ kind }, {})).toEqual({ deed: kind });
    const view = { sessionId: 'b', previous: 'a', next: 'c' };
    expect(commandAction({ kind: 'previousConversation' }, view)).toEqual({ go: { page: 'conversation', id: 'a' } });
    expect(commandAction({ kind: 'nextConversation' }, view)).toEqual({ go: { page: 'conversation', id: 'c' } });
  });

  it('go nowhere past an end, though the menu had not heard of it yet', () => {
    expect(commandAction({ kind: 'previousConversation' }, { sessionId: 'a', next: 'b' })).toBeUndefined();
    expect(commandAction({ kind: 'nextConversation' }, { sessionId: 'b', previous: 'a' })).toBeUndefined();
  });

  it('leave a dialog what is in it, marks on an image say, as a new conversation does', () => {
    const view = { sessionId: 'b', previous: 'a', next: 'c', dialogHolds: true };
    const leaving = [
      'back',
      'forward',
      'previousConversation',
      'nextConversation',
      'newConversation',
      'settings',
    ] as const;
    for (const kind of leaving) expect(commandAction({ kind }, view), kind).toBeUndefined();
    // The page stays where it is for these.
    for (const kind of ['toggleSidebar', 'shortcuts'] as const)
      expect(commandAction({ kind }, view), kind).toEqual({ deed: kind });
  });

  it('show the list of keys, and do not close it, when another window asks for it', () => {
    expect(commandAction({ kind: 'shortcuts', show: true }, {})).toEqual({ deed: 'showShortcuts' });
  });

  it('quote what is selected in this page, whatever waits, and send nothing', () => {
    const pending = { decisionId: 'd1', choices: ['yes', 'no'] };
    for (const view of [{}, { sessionId: 'b', pending }, { sessionId: 'b', dialogHolds: true }])
      expect(commandAction({ kind: 'quote' }, view)).toEqual({ deed: 'quote' });
  });

  it('never answer an approval or a question, whichever waits', () => {
    const pending = { decisionId: 'd1', choices: ['yes', 'no'] };
    for (const kind of MOVES)
      for (const over of [{}, { questionWaiting: true }]) {
        const view = { sessionId: 'b', previous: 'a', next: 'c', pending, ...over };
        expect(commandAction({ kind }, view)?.request, kind).toBeUndefined();
      }
  });
});

describe('what the page tells the app of its window', () => {
  const state = { sessionId: 's1', canStop: false, approvalWaiting: false };
  const teller = () => {
    const told: WindowState[] = [];
    return { told, t: stateTeller((s) => told.push(s)) };
  };

  it('has whether a selection can be quoted, said again only when that is another answer', () => {
    const { told, t } = teller();
    t.canQuote(true);
    expect(told).toEqual([]);
    t.say(state);
    t.canQuote(false);
    expect(told).toEqual([state]);
    t.canQuote(true);
    t.canQuote(true);
    expect(told.slice(1)).toEqual([{ ...state, canQuote: true }]);
    t.canQuote(false);
    expect(told.slice(2)).toEqual([{ ...state, canQuote: false }]);
  });

  it('asks about the selection again once the window shows something else', () => {
    const { told, t } = teller();
    t.say(state);
    t.canQuote(true);
    t.say({ ...state, canStop: true });
    t.canQuote(true);
    expect(told.slice(2)).toEqual([
      { ...state, canStop: true },
      { ...state, canStop: true, canQuote: true },
    ]);
  });
});

describe('runCommand', () => {
  const pending = { decisionId: 'd1', choices: ['no', 'yes'] };
  const view = { sessionId: 's1', cwd: '/work/app', pending };
  const handlers = (o: { request?: () => Promise<unknown>; open?: () => Promise<void> } = {}) => {
    const shown: string[] = [];
    const went: unknown[] = [];
    return {
      shown,
      went,
      h: {
        request: o.request ?? (async () => ({})),
        open: o.open ?? (async () => {}),
        go: (route: unknown) => void went.push(route),
        reveal: () => {},
        composer: (ask: string) => void went.push(`composer ${ask}`),
        deed: (deed: string) => void went.push(`deed ${deed}`),
        fail: (message: string) => void shown.push(message),
      },
    };
  };

  it('goes home before asking for the message box, so the ask waits for the box home mounts', () => {
    const { went, h } = handlers();
    runCommand({ kind: 'toggleDictation' }, { page: 'settings' }, h);
    runCommand({ kind: 'focusComposer' }, { page: 'conversation' }, h);
    expect(went).toEqual([{ page: 'home' }, 'composer dictate', 'composer focus']);
  });

  it('hands the window what only it can do', () => {
    const { went, h } = handlers();
    runCommand({ kind: 'back' }, {}, h);
    runCommand({ kind: 'shortcuts' }, {}, h);
    runCommand({ kind: 'nextConversation' }, { sessionId: 'a', next: 'b' }, h);
    expect(went).toEqual(['deed back', 'deed shortcuts', { page: 'conversation', id: 'b' }]);
  });

  it('shows the refusal of a folder from ⌘O, Open Recent or the Dock, instead of doing nothing', async () => {
    const refusal = 'Quail can only work in folders inside /Users/me. /Volumes/disk/app is not one of them.';
    const { shown, h } = handlers({ open: () => Promise.reject(new Error(refusal)) });
    runCommand({ kind: 'openFolder', path: '/Volumes/disk/app' }, {}, h);
    await tick();
    expect(shown).toEqual([refusal]);
  });

  it("shows why a Stop, Allow Once or Decline the engine refused didn't happen", async () => {
    const { shown, h } = handlers({ request: () => Promise.reject(new Error('The conversation is closed.')) });
    const stopping = { ...view, stop: { sessionId: 's1' } };
    for (const kind of ['stop', 'allowOnce', 'decline'] as const) runCommand({ kind }, stopping, h);
    await tick();
    expect(shown).toEqual([
      'The conversation is closed.',
      'The conversation is closed.',
      'The conversation is closed.',
    ]);
  });

  it('shows nothing when the command works, and goes where it says', async () => {
    const { shown, went, h } = handlers();
    runCommand({ kind: 'openFolder', path: '/Users/me/app' }, {}, h);
    runCommand({ kind: 'stop' }, { ...view, stop: { sessionId: 's1' } }, h);
    runCommand({ kind: 'settings' }, {}, h);
    await tick();
    expect(shown).toEqual([]);
    expect(went).toEqual(['composer stopSending', { page: 'settings' }]);
  });
});

describe('windowView', () => {
  const conv = (
    over: { cwd?: string; busy?: boolean; canStop?: boolean } = {},
    pending: { decisionId: string; choices: string[] }[] = [],
  ) => ({
    status: { cwd: '/work', busy: false, ...over },
    pending,
    transcript: { n: Math.random() },
    lastSeq: Math.random(),
  });

  it('gives equal values for conversation states that differ only by a streamed frame', () => {
    const approval = { decisionId: 'd', choices: ['yes'] };
    const a = windowView('s', conv({}, [approval]));
    const b = windowView('s', conv({}, [approval]));
    expect(b).toEqual(a);
    expect(b.pending).toBe(a.pending);
  });

  it('reports the folder, busy and waiting approval, and nothing without a conversation', () => {
    expect(windowView('s', conv({ busy: true }, [{ decisionId: 'd', choices: ['no'] }]))).toMatchObject({
      state: { sessionId: 's', cwd: '/work', canStop: true, approvalWaiting: true },
    });
    // Files are going back (#492): the menu's Stop would end nothing.
    expect(windowView('s', conv({ busy: true, canStop: false })).state.canStop).toBe(false);
    expect(windowView(undefined, undefined).state).toEqual({ canStop: false, approvalWaiting: false });
  });
});

describe('markTitleBar', () => {
  it('marks the page of a window with no title bar, so the stylesheet leaves its buttons room', () => {
    const root = { dataset: {} as DOMStringMap };
    markTitleBar(root, { titleBarHidden: true });
    expect(root.dataset.titleBar).toBe('hidden');
  });

  it('leaves the page of a document window, which keeps its title bar, and of a browser unmarked', () => {
    for (const bridge of [{ titleBarHidden: false }, { titleBarHidden: false, liquidGlass: true }, undefined]) {
      const root = { dataset: {} as DOMStringMap };
      markTitleBar(root, bridge);
      expect(root.dataset.titleBar).toBeUndefined();
      expect(root.dataset.glass).toBeUndefined();
    }
  });

  it('marks the page of a window that draws Liquid Glass behind its sidebar, so the sidebar stays clear over it', () => {
    const glass = { dataset: {} as DOMStringMap };
    markTitleBar(glass, { titleBarHidden: true, liquidGlass: true });
    expect(glass.dataset).toEqual({ titleBar: 'hidden', glass: 'native' });
    const plain = { dataset: {} as DOMStringMap };
    markTitleBar(plain, { titleBarHidden: true, liquidGlass: false });
    expect(plain.dataset.glass).toBeUndefined();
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

describe('which folders the recent list records', () => {
  it('records a folder the owner gave, in any mode, and not the home folder a chat fell back to', () => {
    expect(recordsFolder({})).toBe(true);
    expect(recordsFolder({ fromRoot: false })).toBe(true);
    expect(recordsFolder({ fromRoot: true })).toBe(false);
  });
});
