import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pagePalette } from '../src/art/pagethemes';
import { COVEY, FJORD } from '../src/art/palette';
import type { Connection } from '../web/src/connection';
import {
  type DesktopBridge,
  type DesktopCommand,
  TERMINAL_PORT_MESSAGE,
  type TerminalBridge,
} from '../web/src/desktop';
import { filledText, setDraft, takeDraft } from '../web/src/draft';
import type { Conversations } from '../web/src/store';
import { emptyConversation } from '../web/src/store';
import {
  ATTACH_CUT_NOTICE,
  ATTACH_MAX_BYTES,
  ATTACH_SCROLLBACK_LINES,
  attachBlock,
  cleanLine,
  homeOf,
  tildePath,
} from '../web/src/terminal/attach';
import {
  exitLine,
  PORT_WAIT_MS,
  portRendezvous,
  readPortMessage,
  setTerminalOpen,
  sidePanes,
  subscribeTerminal,
  TERMINAL_LOST,
  TERMINAL_MODULE,
  terminalKeyAction,
  terminalOpen,
} from '../web/src/terminal/pane';
import { terminalColors } from '../web/src/terminal/theme';
import { Conversation } from '../web/src/views/Conversation';
import { contrast, luminance } from './css';
import { inPage } from './terminal-harness';

const CWD = '/Users/scotty/source/quail';
const where = { cwd: CWD, home: '/Users/scotty' };

describe('the attach block', () => {
  it('fences the screen under its scrollback, headed by the folder with ~ for home', () => {
    const block = attachBlock({ scrollback: ['$ ls'], screen: ['a.txt  b.txt', '$ '] }, where);
    expect(block).toBe(['Terminal (~/source/quail):', '```text', '$ ls', 'a.txt  b.txt', '$', '```'].join('\n'));
  });

  it('prefers the selection to the screen', () => {
    const block = attachBlock({ selection: 'just this\nand this', scrollback: ['x'], screen: ['y'] }, where);
    expect(block).toBe(['Terminal (~/source/quail):', '```text', 'just this', 'and this', '```'].join('\n'));
  });

  it('uses the screen when the selection is only blank', () => {
    expect(attachBlock({ selection: '  \n', scrollback: [], screen: ['y'] }, where)).toContain('\ny\n');
  });

  it('strips escape codes and carriage returns, and drops trailing blank lines', () => {
    const block = attachBlock(
      {
        scrollback: [],
        screen: [
          '\x1b[1;32mok\x1b[0m \x1b]8;;https://x.test\x07link\x1b]8;;\x07\r',
          '\x1b(Bdone\x1b[K   ',
          '',
          '   ',
          '',
        ],
      },
      where,
    );
    expect(block).toBe(['Terminal (~/source/quail):', '```text', 'ok link', 'done', '```'].join('\n'));
    expect(cleanLine('\ttab\x07 ')).toBe('\ttab');
  });

  it('strips C1 controls and bidi marks, overrides and isolates', () => {
    expect(cleanLine('a\x85b\x9bc\x80d')).toBe('abcd');
    expect(cleanLine('rm \u202Etxt.exe\u202C \u2066x\u2069\u200E\u200F')).toBe('rm txt.exe x');
    expect(cleanLine('café ünïcode')).toBe('café ünïcode');
  });

  it('takes at most 200 lines of scrollback, the latest', () => {
    const scrollback = Array.from({ length: 500 }, (_, i) => `line ${i}`);
    const block = attachBlock({ scrollback, screen: ['$'] }, where) ?? '';
    const body = block.split('\n').slice(2, -1);
    expect(body).toHaveLength(ATTACH_SCROLLBACK_LINES + 1);
    expect(body[0]).toBe('line 300');
    expect(body.at(-2)).toBe('line 499');
  });

  it('keeps the end of a body over 16 KB and says the start was cut', () => {
    const line = 'x'.repeat(99);
    const selection = Array.from({ length: 400 }, (_, i) => `${i} ${line}`).join('\n');
    const block = attachBlock({ selection, scrollback: [], screen: [] }, where) ?? '';
    const body = block.split('\n').slice(2, -1);
    expect(body[0]).toBe(ATTACH_CUT_NOTICE);
    expect(body.at(-1)).toBe(`399 ${line}`);
    expect(new TextEncoder().encode(body.join('\n')).length).toBeLessThanOrEqual(ATTACH_MAX_BYTES);
    // Whole lines are dropped, not cut through.
    expect(body[1]).toMatch(/^\d+ x+$/);
  });

  it('keeps the end of a single line heavier than the cap, on a character boundary', () => {
    const selection = `${'é'.repeat(10_000)}END`;
    const body = (attachBlock({ selection, scrollback: [], screen: [] }, where) ?? '').split('\n').slice(2, -1);
    expect(body[0]).toBe(ATTACH_CUT_NOTICE);
    expect(body[1].endsWith('éEND')).toBe(true);
    expect(body[1]).not.toContain('�');
    expect(new TextEncoder().encode(body.join('\n')).length).toBeLessThanOrEqual(ATTACH_MAX_BYTES);
  });

  it('uses a longer fence when the output holds one', () => {
    const block = attachBlock({ selection: '```js\nx\n```', scrollback: [], screen: [] }, where) ?? '';
    expect(block.split('\n')[1]).toBe('````text');
    expect(block.endsWith('\n````')).toBe(true);
  });

  it('is undefined when there is nothing to attach', () => {
    expect(attachBlock({ scrollback: ['', ' '], screen: ['', ''] }, where)).toBeUndefined();
  });

  it('writes home as ~ only for the home folder and what is inside it', () => {
    expect(tildePath('/Users/scotty', '/Users/scotty')).toBe('~');
    expect(tildePath('/Users/scotty/x', '/Users/scotty/')).toBe('~/x');
    expect(tildePath('/Users/scottyb/x', '/Users/scotty')).toBe('/Users/scottyb/x');
    expect(tildePath('/tmp/x', undefined)).toBe('/tmp/x');
    expect(homeOf('/Users/scotty/source')).toBe('/Users/scotty');
    expect(homeOf('/home/quail')).toBe('/home/quail');
    expect(homeOf('/private/tmp')).toBeUndefined();
  });

  it('is added after what the composer already holds', () => {
    expect(filledText('', { text: 'block', append: true })).toBe('block');
    expect(filledText('look at this:  \n', { text: 'block', append: true })).toBe('look at this:\n\nblock');
    expect(filledText('old', { text: 'new' })).toBe('new');
    setDraft('block', 's1', { append: true });
    expect(takeDraft('s1')).toEqual({ text: 'block', images: [], send: false, append: true });
  });
});

describe("the terminal pane's logic", () => {
  afterEach(() => setTerminalOpen('a', false));

  it('remembers per conversation whether the terminal is shown, and says when it changes', () => {
    const heard = vi.fn();
    const stop = subscribeTerminal(heard);
    expect(terminalOpen('a')).toBe(false);
    setTerminalOpen('a', true);
    expect(terminalOpen('a')).toBe(true);
    expect(terminalOpen('b')).toBe(false);
    setTerminalOpen('a', true);
    expect(heard).toHaveBeenCalledTimes(1);
    setTerminalOpen('a', false);
    expect(heard).toHaveBeenCalledTimes(2);
    stop();
  });

  it('takes ⌘C with a selection, ⌘K and ⌘⇧A for itself, leaves the menu its shortcuts and the shell the rest', () => {
    const key = (k: string, mods: Partial<KeyboardEvent> = {}) =>
      ({
        type: 'keydown',
        key: k,
        metaKey: true,
        ctrlKey: false,
        altKey: false,
        shiftKey: false,
        ...mods,
      }) as KeyboardEvent;
    expect(terminalKeyAction(key('c'), true)).toBe('copy');
    // Without a selection ⌘C is the Edit menu's, which has nothing to copy.
    expect(terminalKeyAction(key('c'), false)).toBe('app');
    expect(terminalKeyAction(key('k'), false)).toBe('clear');
    expect(terminalKeyAction(key('A', { shiftKey: true }), false)).toBe('attach');
    for (const k of ['v', 'n', 'f', ',', '.', 'Enter']) expect(terminalKeyAction(key(k), false)).toBe('app');
    expect(terminalKeyAction(key('f', { ctrlKey: true }), false)).toBe('app');
    const ctrl = { metaKey: false, ctrlKey: true };
    // View ▸ Terminal and View ▸ Changes (electron/menu.ts).
    expect(terminalKeyAction(key('`', ctrl), false)).toBe('app');
    expect(terminalKeyAction(key('G', { ...ctrl, shiftKey: true }), false)).toBe('app');
    expect(terminalKeyAction(key('g', ctrl), false)).toBeUndefined();
    expect(terminalKeyAction(key('`', { metaKey: false }), false)).toBeUndefined();
    expect(terminalKeyAction(key('c', { metaKey: false, ctrlKey: true }), true)).toBeUndefined();
    expect(terminalKeyAction(key('k', { type: 'keyup' }), false)).toBeUndefined();
    expect(terminalKeyAction(key('k', { shiftKey: true }), false)).toBe('app');
  });

  it('stacks the 3D viewer above the terminal when both are open', () => {
    const none = { viewer: false, mockups: false, diff: false, terminal: false };
    expect(sidePanes(none)).toEqual([]);
    expect(sidePanes({ ...none, viewer: true })).toEqual(['viewer']);
    expect(sidePanes({ ...none, terminal: true })).toEqual(['terminal']);
    expect(sidePanes({ ...none, viewer: true, terminal: true })).toEqual(['viewer', 'terminal']);
  });

  it('sidePanes stacks viewer, mockups, diff, terminal in that order', () => {
    expect(sidePanes({ viewer: true, mockups: true, diff: true, terminal: true })).toEqual([
      'viewer',
      'mockups',
      'diff',
      'terminal',
    ]);
    expect(sidePanes({ viewer: false, mockups: true, diff: false, terminal: true })).toEqual(['mockups', 'terminal']);
  });

  it("reads output and the exit from the terminal's port, and nothing else", () => {
    expect(readPortMessage('hi')).toEqual({ output: 'hi' });
    expect(readPortMessage({ exit: 130 })).toEqual({ exit: 130 });
    expect(readPortMessage({ exit: '1' })).toBeUndefined();
    expect(readPortMessage(null)).toBeUndefined();
    expect(exitLine(0)).toBe('[Process exited with code 0]');
  });

  it('draws in the page’s palette, Fjord, as hex colours for the canvas, distinct for dark and light', () => {
    for (const theme of ['dark', 'light'] as const) {
      const colors = terminalColors(theme);
      for (const value of Object.values(colors)) expect(value).toMatch(/^#[0-9a-f]{6}$/i);
      expect(colors.foreground).not.toBe(colors.background);
      // On the code colour, as the pane around it (--quail-code-fill), with the page's ink and accent.
      expect(colors).toMatchObject({
        background: FJORD[theme].code,
        foreground: FJORD[theme].ink,
        cursor: FJORD[theme].accent,
        selectionBackground: FJORD[theme].sel,
      });
      // The plum accent is the terminal's magenta, and blue stays a blue: Covey's slate-blue, the terminal UI's accent.
      expect(colors.magenta).toBe(FJORD[theme].accent);
      expect(colors.blue).toBe(COVEY[theme].accent);
      // Bright magenta is a step lighter plum, and still reads on the pane.
      expect(luminance(colors.brightMagenta), theme).toBeGreaterThan(luminance(colors.magenta));
      expect(contrast(colors.brightMagenta, colors.background), theme).toBeGreaterThanOrEqual(4.5);
    }
    expect(terminalColors('dark').background).toBe('#142020');
    expect(terminalColors('light').background).toBe('#e6eeee');
  });

  it('draws in the theme chosen for the scheme', () => {
    const { roles } = pagePalette('dark', 'nord');
    expect(terminalColors('dark', 'nord')).toMatchObject({
      background: roles.code,
      foreground: roles.ink,
      red: roles.danger,
    });
  });

  it('loads the emulator by path, from its own build entry', () => {
    expect(TERMINAL_MODULE).toBe('/terminal.js');
  });
});

describe("the pane's meeting with its terminal's port", () => {
  const self = { source: 'this window', origin: 'quail://app', type: 'quail:terminal-port' };
  const fakePort = () => ({ close: vi.fn() }) as unknown as MessagePort & { close: ReturnType<typeof vi.fn> };
  const message = (id: string, port: MessagePort, o: { source?: unknown; origin?: string; type?: string } = {}) => ({
    data: { type: o.type ?? self.type, id },
    origin: o.origin ?? self.origin,
    source: (o.source ?? self.source) as MessageEventSource,
    ports: [port],
  });
  afterEach(() => vi.useRealTimers());

  it('keeps a port that arrives before open answers, for its id', async () => {
    const r = portRendezvous(self);
    const port = fakePort();
    r.onMessage(message('t1', port));
    expect(await r.portFor('t1')).toBe(port);
  });

  it('hands over a port that arrives after it was asked for', async () => {
    const r = portRendezvous(self);
    const port = fakePort();
    const asked = r.portFor('t1');
    r.onMessage(message('t2', fakePort()));
    r.onMessage(message('t1', port));
    expect(await asked).toBe(port);
  });

  it('ignores a message from another window, another origin or of another type, and one without a port', async () => {
    vi.useFakeTimers();
    const r = portRendezvous(self);
    const asked = r.portFor('t1', 1000);
    r.onMessage(message('t1', fakePort(), { source: 'a frame' }));
    r.onMessage(message('t1', fakePort(), { origin: 'https://evil.test' }));
    r.onMessage(message('t1', fakePort(), { type: 'quail:port' }));
    r.onMessage({ ...message('t1', fakePort()), ports: [] });
    r.onMessage({ ...message('t1', fakePort()), data: { type: self.type, id: 7 } });
    vi.advanceTimersByTime(1000);
    expect(await asked).toBeUndefined();
  });

  it('the terminal rendezvous ignores a terminal-port message from a frame', async () => {
    vi.useFakeTimers();
    const r = portRendezvous(self);
    const asked = r.portFor('t1', 1000);
    // A mockup's script posts the preload's message to its parent: its source is the frame's window, its origin
    // the sandbox's opaque one.
    const frame = { postMessage: () => {} };
    r.onMessage(message('t1', fakePort(), { source: frame, origin: 'null' }));
    r.onMessage(message('t1', fakePort(), { source: frame }));
    vi.advanceTimersByTime(1000);
    expect(await asked).toBeUndefined();
  });

  it('gives up after the wait, by default five seconds', async () => {
    vi.useFakeTimers();
    const r = portRendezvous(self);
    const asked = r.portFor('t1');
    vi.advanceTimersByTime(PORT_WAIT_MS - 1);
    const late = fakePort();
    vi.advanceTimersByTime(1);
    expect(await asked).toBeUndefined();
    // A port that comes after the wait is kept, and closed with the rest on dispose.
    r.onMessage(message('t1', late));
    r.dispose();
    expect(late.close).toHaveBeenCalledOnce();
  });

  it('closes ports nobody asked for when disposed, gives up a wait, and takes nothing after', async () => {
    const r = portRendezvous(self);
    const early = fakePort();
    r.onMessage(message('t9', early));
    const asked = r.portFor('t1');
    r.dispose();
    expect(early.close).toHaveBeenCalledOnce();
    expect(await asked).toBeUndefined();
    const after = fakePort();
    r.onMessage(message('t2', after));
    expect(await r.portFor('t2')).toBeUndefined();
  });
});

describe('the conversation page and the terminal', () => {
  const connection = {
    onEvent: () => () => {},
    request: () => new Promise(() => {}),
    engineVersion: '0.4.0',
  } as unknown as Connection;
  const page = (sessionId = 's') => {
    const state = emptyConversation({ cwd: CWD });
    const conversations = { subscribe: () => () => {}, get: () => state, resets: () => 0 } as unknown as Conversations;
    return renderToStaticMarkup(createElement(Conversation, { connection, conversations, sessionId }));
  };
  const terminal: TerminalBridge = {
    open: async () => ({ ok: true, id: 't1' }),
    resize: () => {},
    close: () => {},
    mayClose: async () => true,
    commands: async () => [],
  };
  const bridge = (o: Partial<DesktopBridge> = {}) =>
    ({ onCommand: (_fn: (c: DesktopCommand) => void) => () => {}, ...o }) as DesktopBridge;

  beforeEach(() => setTerminalOpen('s', false));
  afterEach(() => {
    setTerminalOpen('s', false);
    vi.unstubAllGlobals();
  });

  it('offers no terminal in quail web, which has no bridge, even when one was asked for', () => {
    setTerminalOpen('s', true);
    const out = page();
    expect(out).not.toContain('terminal');
    expect(out).not.toContain('conversation-row');
  });

  it('offers no terminal in an app whose bridge has none', () => {
    vi.stubGlobal('quailDesktop', bridge());
    setTerminalOpen('s', true);
    expect(page()).not.toContain('terminal');
  });

  it('has the light and dark button right after the terminal one, and without a terminal too', () => {
    vi.stubGlobal('quailDesktop', bridge({ terminal }));
    const labels = [...page().matchAll(/<button[^>]*aria-label="([^"]*)"/g)].map((m) => m[1]);
    // A static render draws dark, so the button offers light.
    expect(labels[labels.indexOf('Show the terminal') + 1]).toBe('Use light mode');
    vi.unstubAllGlobals();
    expect(page()).toContain('aria-label="Use light mode"');
  });

  it('offers a button to show it in the app, and shows the pane beside the transcript once open', () => {
    vi.stubGlobal('quailDesktop', bridge({ terminal }));
    const closed = page();
    expect(closed).toContain('aria-label="Show the terminal"');
    expect(closed).not.toContain('terminal-pane');
    setTerminalOpen('s', true);
    const open = page();
    expect(open).toContain('aria-label="Hide the terminal"');
    expect(open).toMatch(/<div class="conversation-row"><div class="chat-area">/);
    expect(open).toContain('role="separator"');
    expect(open).toMatch(
      /<div class="conversation-side" style="[^"]*"><section class="terminal-pane" aria-label="Terminal" tabindex="-1">/,
    );
    expect(open).toContain('<bdi>~/source/quail</bdi>');
    expect(open).toContain('aria-label="Attach to message (⌘⇧A)"');
    // Another conversation in the window keeps its own choice.
    expect(page('other')).not.toContain('terminal-pane');
  });
});

/** The conversation page, in a real page, with a shell already running in conversation `s`. */
const CONVERSATION_PAGE = {
  stdin: {
    contents: `
      import { createElement } from 'react';
      import { createRoot } from 'react-dom/client';
      import { emptyConversation } from './web/src/store';
      import { liveTerminals } from './web/src/terminal/live';
      import { setTerminalOpen } from './web/src/terminal/pane';
      export { setTerminalOpen };
      import { Conversation } from './web/src/views/Conversation';
      const never = () => new Promise(() => {});
      const parts = { request: never, offers: () => false, engineVersion: '0.4.0' };
      // Whatever else the page asks of its connection is a listener to add.
      const connection = new Proxy(parts, { get: (has, name) => has[name] ?? (() => () => {}) });
      const state = emptyConversation({ cwd: '/w' });
      const conversations = { subscribe: () => () => {}, get: () => state, resets: () => 0 };
      export const start = (at) => {
        const element = document.createElement('div');
        element.id = 'screen';
        const shell = { cwd: '/w', element, phase: { kind: 'running' }, ended: false };
        Object.assign(shell, {
          end: () => { shell.ended = true; element.remove(); },
          mayEnd: async () => shell.may,
          watch: (fn) => { shell.change = (phase) => fn((shell.phase = phase)); fn(shell.phase); return () => {}; },
          emulator: () => undefined,
          onAttach: () => {},
        });
        window.quailDesktop = {
          onCommand: () => () => {},
          terminal: { open: never, resize() {}, close() {}, mayClose: never },
        };
        liveTerminals.acquire('s', () => shell);
        setTerminalOpen('s', true);
        const root = createRoot(at);
        const show = (id) => root.render(id && createElement(Conversation, { connection, conversations, sessionId: id, key: id }));
        return { shell, show };
      };`,
    resolveDir: process.cwd(),
    loader: 'tsx' as const,
  },
  external: ['*.woff2', '*.woff', '*.ttf'],
};

describe.runIf(process.platform === 'darwin')('leaving a conversation and closing its pane', () => {
  it('keeps the shell and its screen while another page shows, and ends it only from the pane, if it may', async () => {
    const got = await inPage({
      entry: CONVERSATION_PAGE,
      body: '<div id="root" style="width:800px;height:600px"></div>',
      script: `
        const { shell, show } = T.start(document.getElementById('root'));
        const now = () => [shell.ended, !!document.getElementById('screen')];
        const press = async (label) => {
          document.querySelector('[aria-label="' + label + '"]').click();
          await wait();
        };
        show('s');
        await wait();
        const shown = now();
        show();
        await wait();
        const away = now();
        show('other');
        await wait();
        const elsewhere = now();
        show('s');
        await wait();
        const back = now();
        shell.may = false;
        await press('Close the terminal');
        const refused = now();
        await press('Hide the terminal');
        const refusedAgain = now();
        shell.may = true;
        await press('Close the terminal');
        return { shown, away, elsewhere, back, refused, refusedAgain, closed: now() };`,
    });
    expect(got).toEqual({
      shown: [false, true],
      away: [false, false],
      elsewhere: [false, false],
      back: [false, true],
      refused: [false, true],
      refusedAgain: [false, true],
      closed: [true, false],
    });
  }, 60_000);

  it('says when a terminal can show no more, and starts a new one only when its shell may end', async () => {
    const got = await inPage({
      entry: CONVERSATION_PAGE,
      body: '<div id="root" style="width:800px;height:600px"></div>',
      script: `
        const { shell, show } = T.start(document.getElementById('root'));
        show('s');
        await wait();
        shell.change({ kind: 'lost' });
        await wait();
        const says = document.querySelector('.terminal-pane [role="alert"]')?.textContent;
        const attach = document.querySelector('[aria-label^="Attach to message"]');
        const restart = async () => {
          [...document.querySelectorAll('.terminal-pane button')].find((b) => b.textContent === 'Restart')?.click();
          await wait();
          return shell.ended;
        };
        shell.may = false;
        const refused = await restart();
        shell.may = true;
        return { says, attach: attach.disabled || attach.getAttribute('aria-disabled') === 'true', refused, ended: await restart() };`,
    });
    expect(got).toEqual({
      says: 'This terminal failed on some output and can show no more. Its shell keeps running until you restart it.',
      attach: true,
      refused: false,
      ended: true,
    });
  }, 60_000);

  it('says so too when the emulator fails while the terminal is still starting', async () => {
    const module = `let failed = false;
      const fit = (onFail) => {
        if (!failed) onFail(new Error('memory access out of bounds'));
        failed = true;
        return { cols: 80, rows: 24 };
      };
      export const createEmulator = async (_at, { onFail }) => ({
        fit: () => fit(onFail), onData: () => () => {}, onKey() {}, write() {}, focus() {}, setColors() {}, dispose() {},
      });`;
    // The page loads the emulator's module by path (TERMINAL_MODULE); here that is a fake one.
    const map = { imports: { [TERMINAL_MODULE]: `data:text/javascript,${encodeURIComponent(module)}` } };
    const got = await inPage({
      entry: CONVERSATION_PAGE,
      body: `<script type="importmap">${JSON.stringify(map)}</script><div id="root" style="width:800px;height:600px"></div>`,
      script: `
        const { show } = T.start(document.getElementById('root'));
        let opened = 0;
        window.quailDesktop.terminal.open = async () => {
          opened++;
          const { port1 } = new MessageChannel();
          // As the preload's message, which a page opened from a file can't post to itself.
          const from = { origin: location.origin, source: window, ports: [port1] };
          const data = { type: ${JSON.stringify(TERMINAL_PORT_MESSAGE)}, id: 'one' };
          window.dispatchEvent(new MessageEvent('message', { data, ...from }));
          return { ok: true, id: 'one' };
        };
        T.setTerminalOpen('new', true);
        show('new');
        await wait();
        await wait();
        return { opened, says: document.querySelector('.terminal-pane [role="alert"]')?.textContent };`,
    });
    expect(got).toEqual({ opened: 1, says: TERMINAL_LOST });
  }, 60_000);
});
