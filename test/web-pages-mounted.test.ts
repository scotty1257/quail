import { act, createElement, type ReactElement } from 'react';
import type { Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Connection, type ConnectionState, RequestError, type WebSocketLike } from '../web/src/connection';
import { getCollapsed, setCollapsed } from '../web/src/sidebar';
import { type Request, shortDate } from '../web/src/views/page';
import { FakeEvent, type FakeNode, installFakeWindow } from './fake-dom';

/*
 * The settings and home pages in a running page: React's client renderer on a fake document, so their effects load
 * what they load and a failure reaches the screen. Astryx's NumberInput is a stand-in that keeps its props, so a test
 * steps and commits it by calling its handlers as the control would.
 */

const seen = vi.hoisted(() => ({
  number: undefined as
    | { onChange: (value: number | null) => void; onBlur: () => void; onEnter: () => void; value: number | null }
    | undefined,
  /** What the device answers when the enrol page asks it for a passkey. */
  enrol: (): Promise<void> => Promise.resolve(),
}));

vi.mock('../web/src/webauthn', async (original) => ({
  ...(await original<typeof import('../web/src/webauthn')>()),
  enrolPasskey: () => seen.enrol(),
}));

vi.mock('@astryxdesign/core/NumberInput', () => ({
  NumberInput: (props: NonNullable<typeof seen.number>) => {
    seen.number = props;
    return null;
  },
}));

// The model picker's dialog, closed here, looks itself up with CSS.escape, which the fake document does not have.
vi.mock('../web/src/views/ModelPicker', async (original) => ({
  ...(await original<typeof import('../web/src/views/ModelPicker')>()),
  ModelPicker: () => null,
}));

/** The fake page: one for the imports below, then a fresh one for each test, its stubs undone after it. */
let win = installFakeWindow();
let createRoot: typeof import('react-dom/client').createRoot;
let Settings: typeof import('../web/src/views/Settings');
let Home: typeof import('../web/src/views/Home');
let Health: typeof import('../web/src/views/Health');
let SignIn: typeof import('../web/src/views/SignIn');
let Conversation: typeof import('../web/src/views/Conversation').Conversation;
const mounted: { root: Root; node: FakeNode }[] = [];

beforeAll(async () => {
  ({ createRoot } = await import('react-dom/client'));
  Settings = await import('../web/src/views/Settings');
  Home = await import('../web/src/views/Home');
  Health = await import('../web/src/views/Health');
  SignIn = await import('../web/src/views/SignIn');
  ({ Conversation } = await import('../web/src/views/Conversation'));
});

beforeEach(() => {
  win = installFakeWindow();
});

afterEach(async () => {
  for (const { root, node } of mounted.splice(0)) {
    await act(async () => root.unmount());
    node.parentNode?.removeChild(node);
  }
  seen.number = undefined;
  // A test's fetch stub must not answer the next test's loads.
  vi.unstubAllGlobals();
});

/** Mounts `element` and lets its effects and their loads settle; the node it is drawn in. */
async function mount(element: ReactElement): Promise<FakeNode> {
  const node = win.document.createElement('div');
  win.document.body.appendChild(node);
  const root = createRoot(node as unknown as Element);
  mounted.push({ root, node });
  await act(async () => root.render(element));
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  return node;
}

/** An engine that answers the settings page with no fields and leaves every other question unanswered. */
const engine = ((method: string) => {
  if (method === 'config.fields') return Promise.resolve({ fields: [] });
  return new Promise(() => {});
}) as Request;

describe('the Voice section', () => {
  const field = (section: string, key: string, label: string) => ({
    key,
    section,
    label,
    help: '',
    kind: 'bool' as const,
    applies: 'now' as const,
    editable: true,
    value: false,
  });
  const fields = [
    field('Models', 'local.start', 'Start the local model server'),
    field('Voice', 'voice.speak', 'Read answers aloud'),
    field('Voice', 'voice.input', 'Voice input (ctrl+t)'),
  ];
  const engineWith = ((method: string) =>
    method === 'config.fields' ? Promise.resolve({ fields }) : new Promise(() => {})) as Request;

  /** The names of the page's sections, and of the settings each Voice section shows. */
  async function sections(voice: boolean) {
    vi.stubGlobal('fetch', () => new Promise(() => {}));
    const node = await mount(createElement(Settings.SettingsPage, { request: engineWith, voice }));
    const all = node.querySelectorAll('.settings-section');
    const rows = (s: FakeNode) => s.querySelectorAll('.field-row').filter((r) => !r.hasAttribute('hidden'));
    return {
      titles: all.map((s) => s.querySelector('.settings-fold')?.textContent),
      voice: all
        .filter((s) => s.getAttribute('id') === 'settings-voice')
        .map((s) => rows(s).map((r) => r.querySelector('label')?.textContent)),
    };
  }

  it("is one section when the engine offers speech: this device's switches, then the terminal's settings", async () => {
    const page = await sections(true);
    expect(page.titles.filter((t) => t === 'Voice')).toHaveLength(1);
    const own = ['Read answers aloud on this device', 'Say what quail is doing in Talk'];
    expect(page.voice).toEqual([[...own, 'Read answers aloud', 'Voice input (ctrl+t)']]);
  });

  it("is the terminal's settings alone when the engine offers no speech", async () => {
    const page = await sections(false);
    expect(page.titles.filter((t) => t === 'Voice')).toHaveLength(1);
    expect(page.voice).toEqual([['Read answers aloud', 'Voice input (ctrl+t)']]);
  });
});

describe('a number field saves on commit', () => {
  const field = {
    key: 'maxSteps',
    section: 'Agent',
    label: 'Max steps',
    help: 'Steps per turn.',
    kind: 'number' as const,
    applies: 'now' as const,
    editable: true,
    value: 10,
  };

  it("saves on blur or Enter, once, with the last step's value, not on each step Astryx reports through onChange", async () => {
    // NumberInput's onChange fires on every arrow-key step; saving there wrote the config once per step.
    const saved: unknown[][] = [];
    const onSet = async (...args: unknown[]) => {
      saved.push(args);
      return undefined;
    };
    await mount(createElement(Settings.SettingsView, { fields: [field], onSet }));
    const number = () => {
      if (!seen.number) throw new Error('the number field did not render');
      return seen.number;
    };
    await act(async () => {
      number().onChange(11);
      number().onChange(12);
      number().onChange(13);
    });
    expect(saved).toEqual([]);
    await act(async () => number().onBlur());
    expect(saved).toEqual([['maxSteps', 13]]);
    await act(async () => number().onChange(14));
    await act(async () => number().onEnter());
    expect(saved).toEqual([
      ['maxSteps', 13],
      ['maxSteps', 14],
    ]);
  });
});

describe('a connection lost before the answer to a save', () => {
  it('leaves the page with what the engine holds once it is back, and a save that arrived is called saved', async () => {
    vi.stubGlobal('fetch', () => new Promise(() => {}));
    const switches = { 'ui.notify': true, 'ui.mouse': true };
    /** Which change drops the socket: after the engine saved it, or before. */
    let losing: 'answer' | 'change' | undefined;
    const reconnects: (() => void)[] = [];
    const socket = (): WebSocketLike => {
      const s: WebSocketLike = { send, close: () => {}, onopen: null, onmessage: null, onclose: null, onerror: null };
      const say = (frame: object) => s.onmessage?.({ data: JSON.stringify(frame) });
      function send(data: string) {
        const { kind, requestId, method, params } = JSON.parse(data);
        if (kind === 'hello') return say({ kind: 'ready', engine: { version: '1' }, capabilities: [] });
        const reply = (result: object) => say({ kind: 'reply', requestId, ok: true, result });
        if (method === 'config.fields') return reply({ fields: Object.entries(switches).map(asField) });
        if (method !== 'config.set') return;
        if (losing !== 'change') Object.assign(switches, { [params.key]: params.value });
        if (losing) return s.onclose?.({ code: 1006 });
        reply({ saved: true, applies: 'now' });
      }
      queueMicrotask(() => s.onopen?.());
      return s;
    };
    const asField = ([key, value]: [string, boolean]) => ({
      key,
      section: 'Interface',
      label: key,
      help: '',
      kind: 'bool' as const,
      applies: 'now' as const,
      editable: true,
      value,
    });
    const connection = new Connection({ url: 'ws://quail', socket, schedule: (_ms, fn) => void reconnects.push(fn) });
    connection.connect();
    const request = connection.request.bind(connection) as Request;
    const node = await mount(createElement(Settings.SettingsPage, { request, connection }));
    const rows = () => node.querySelectorAll('.settings-section')[1].querySelectorAll('.field-row');
    const input = (at: number) => rows()[at].querySelector('input') as FakeNode & { checked: boolean };
    const flip = async (at: number) => {
      input(at).checked = !input(at).checked;
      await act(async () => void input(at).dispatchEvent(new FakeEvent('click')));
    };
    const says = () => rows().map((r) => r.querySelector('[role="status"]')?.textContent);
    const comeBack = () =>
      act(async () => {
        losing = undefined;
        reconnects.shift()?.();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });

    losing = 'answer';
    await flip(0);
    expect(says()).toEqual(['The connection dropped.', '']);
    await comeBack();
    expect(input(0).checked).toBe(false);
    expect(says()).toEqual(['Saved.', '']);

    losing = 'change';
    await flip(1);
    await comeBack();
    expect(input(1).checked).toBe(true);
    expect(says()).toEqual(['Saved.', 'The connection dropped.']);
  });
});

describe('the Keys section', () => {
  it('says what came of each Set and Remove in an element that was there before, in new text each time', async () => {
    const answers = [
      { ok: false as const, error: "The Keychain can't be opened." },
      { ok: false as const, error: "The Keychain can't be opened." },
      { ok: true as const },
    ];
    const bridge = {
      keys: async () => [{ name: 'BRAVE_API_KEY', source: 'keychain' as const }],
      setKey: () => new Promise<never>(() => {}),
      removeKey: async () => answers.shift() ?? { ok: true as const },
    };
    const node = await mount(createElement(Settings.KeysSection, { bridge }));
    const line = node.querySelector('.field-line') as FakeNode;
    expect(line?.getAttribute('role')).toBe('status');
    expect(line.textContent).toBe('');
    const press = (words: string) =>
      act(async () => {
        const button = node.querySelectorAll('button').find((b) => b.textContent === words);
        button?.dispatchEvent(new FakeEvent('click'));
      });
    await press('Remove');
    const first = line.childNodes[0];
    expect(first.textContent).toBe("The Keychain can't be opened.");
    await press('Remove');
    expect(line.textContent).toBe("The Keychain can't be opened.");
    expect(line.childNodes[0] === first).toBe(false);
    await press('Remove');
    expect(line.textContent).toContain('BRAVE_API_KEY is removed from your Keychain.');
    // Set opens the form and clears the line, which stays the element a screen reader knows.
    await press('Set');
    expect(line.textContent).toBe('');
    expect(node.querySelectorAll('.field-line').map((l) => l === line)).toEqual([true]);
  });
});

describe('the enrol page', () => {
  it("says a passkey wasn't created when that is cancelled, and what to press, not the browser's own error", async () => {
    // Chrome's words for a cancel, a time-out and a device that has no way to make one.
    const raw =
      'The operation either timed out or was not allowed. See: https://www.w3.org/TR/webauthn-2/#sctn-privacy';
    seen.enrol = () => Promise.reject(Object.assign(new Error(raw), { name: 'NotAllowedError' }));
    const signedIn = vi.fn();
    const node = await mount(createElement(SignIn.Enroll, { onSignedIn: signedIn, token: 'abc' }));
    const submit = () => act(async () => void node.querySelector('form')?.dispatchEvent(new FakeEvent('submit')));
    await submit();
    expect(node.querySelector('[role="alert"]')?.textContent).toBe(
      'No passkey was created: it was cancelled, or it took too long. Press Create a passkey to try again.',
    );
    // The next try starts without the last one's message, and any other failure keeps its own words.
    seen.enrol = () => new Promise(() => {});
    await submit();
    expect(node.querySelector('[role="alert"]')).toBeNull();
    expect(signedIn).not.toHaveBeenCalled();
  });
});

describe('Check again on the health page', () => {
  it('says it is checking until the checks are back, then when they last ran', async () => {
    const runs: ((markdown: string) => void)[] = [];
    const request = ((method: string) =>
      new Promise((resolve) => {
        if (method === 'doctor.run') runs.push((markdown) => resolve({ checks: [], markdown } as never));
      })) as Request;
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 11, 24, 9, 5, 1) });
    try {
      const node = await mount(createElement(Health.HealthPage, { request }));
      const button = () => node.querySelector('.page-actions')?.querySelector('button') as FakeNode;
      expect(button().textContent).toBe('Checking…');
      /** What the page's status lines say; Astryx keeps an empty one of its own. */
      const says = () => node.querySelectorAll('[role="status"]').flatMap((s) => s.textContent || []);
      expect(says()).toEqual([]);
      await act(async () => runs[0]('Node is fine'));
      const first = Health.lastCheckedText(Date.now());
      expect(says()).toEqual([first]);
      expect(button().textContent).toBe('Check again');

      await act(async () => void button().dispatchEvent(new FakeEvent('click')));
      expect(button().textContent).toBe('Checking…');
      // The last results stay on the page while it checks.
      expect(node.textContent).toContain('Node is fine');
      vi.setSystemTime(new Date(2026, 11, 24, 9, 5, 9));
      await act(async () => runs[1]('Node is fine'));
      expect(button().textContent).toBe('Check again');
      expect(says()).toEqual([Health.lastCheckedText(Date.now())]);
      expect(Health.lastCheckedText(Date.now())).not.toBe(first);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('the settings page asks /auth only in the browser', () => {
  /** A fetch that records each path and answers /auth/devices with no passkeys and no devices. */
  function recordFetch() {
    const paths: string[] = [];
    vi.stubGlobal('fetch', async (path: string) => {
      paths.push(path);
      return new Response(JSON.stringify({ passkeys: [], devices: [] }), {
        headers: { 'Content-Type': 'application/json' },
      });
    });
    return paths;
  }

  it('in the browser it reads the passkeys and signed-in devices from /auth/devices, once', async () => {
    const paths = recordFetch();
    await mount(createElement(Settings.SettingsPage, { request: engine }));
    expect(paths).toEqual(['/auth/devices']);
  });

  it('names the passkey or device in the button that revokes it', async () => {
    const reply = {
      passkeys: [
        { id: 'p1', device: 'iPhone', created: 0 },
        { id: 'p2', device: 'Passkey', created: Date.UTC(2026, 4, 3, 12) },
        { id: 'p3', device: 'Passkey', created: Date.UTC(2026, 5, 9, 12) },
      ],
      devices: [{ device: 'Safari on iPhone', current: true }],
    };
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify(reply)));
    const page = await mount(createElement(Settings.SettingsPage, { request: engine }));
    const names = [...page.querySelectorAll('button')].map((b) => b.getAttribute('aria-label'));
    expect(names.filter((n) => /^(Remove|Sign out)/.test(n ?? ''))).toEqual([
      'Remove: iPhone',
      `Remove: Passkey, added ${shortDate(Date.UTC(2026, 4, 3, 12))}`,
      `Remove: Passkey, added ${shortDate(Date.UTC(2026, 5, 9, 12))}`,
      'Sign out: Safari on iPhone',
    ]);
  });

  it('in the app, which has no passkeys or devices, it fetches nothing at all', async () => {
    const paths = recordFetch();
    const desktop = {
      openSettingsFile: () => {},
      engineInfo: async () => ({ appVersion: '1.2.3', configPath: '/Users/me/.config/quail/config.toml', log: '' }),
    };
    await mount(createElement(Settings.SettingsPage, { request: engine, desktop }));
    expect(paths).toEqual([]);
  });
});

describe('Settings opened at a section, as /connect opens Keys in the app', () => {
  it('unfolds the section and goes to its heading, once the settings above it have loaded', async () => {
    vi.stubGlobal('fetch', vi.fn());
    vi.stubGlobal('getComputedStyle', () => ({ overflowY: 'auto', getPropertyValue: () => '' }));
    let answer = (_: unknown) => {};
    const request = ((method: string) =>
      new Promise<unknown>((resolve) => {
        if (method === 'config.fields') answer = resolve;
      })) as Request;
    const never = () => new Promise<never>(() => {});
    const desktop = { openSettingsFile: () => {}, engineInfo: never, keys: never, setKey: never, removeKey: never };
    setCollapsed('settings.keys', true);
    const node = await mount(createElement(Settings.SettingsPage, { request, desktop, section: 'Keys' }));
    // The shell's main area, which scrolls: the fake document has neither styles nor parentElement of its own.
    Object.assign(node.querySelector('.settings') ?? {}, { parentElement: node });
    const keys = node.querySelector('#settings-keys');
    expect(keys?.scrolledIntoView).toBe(0);
    await act(async () => answer({ fields: [] }));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(keys?.scrolledIntoView).toBe(1);
    expect(getCollapsed('settings.keys')).toBe(false);
    expect((win.document.activeElement as FakeNode | null)?.textContent).toContain('Keys');
  });
});

describe('a failed load shows instead of being dropped', () => {
  it("shows the app's engine details that failed to load, with the reason", async () => {
    vi.stubGlobal('fetch', vi.fn());
    const desktop = {
      openSettingsFile: () => {},
      engineInfo: async () => {
        throw new Error('the engine did not answer');
      },
    };
    const node = await mount(createElement(Settings.SettingsPage, { request: engine, desktop }));
    expect(node.textContent).toContain("Couldn't load engine details: the engine did not answer");
  });

  it('goes on loading a page over a dropped connection, and shows it once the connection is back', async () => {
    vi.stubGlobal('fetch', vi.fn());
    const asked: { resolve: (v: unknown) => void; reject: (e: Error) => void }[] = [];
    const request = ((method: string) =>
      new Promise<unknown>((resolve, reject) => {
        if (method === 'config.fields') asked.push({ resolve, reject });
      })) as Request;
    const desktop = { openSettingsFile: () => {}, engineInfo: () => new Promise<never>(() => {}) };
    const node = await mount(createElement(Settings.SettingsPage, { request, desktop }));
    await act(async () => asked[0].reject(new RequestError('offline', 'The connection dropped.')));
    // The bar over the page says it is offline. An error here would stay after it, with a Retry that asks twice.
    expect(node.textContent).not.toContain('The connection dropped.');
    expect(node.textContent).toContain('Loading settings…');
    // Asked again without a press of Retry: the connection holds the request until its next socket is ready.
    expect(asked).toHaveLength(2);
    await act(async () => asked[1].resolve({ fields: [] }));
    expect(node.textContent).not.toContain("Couldn't load settings");
  });

  it('reads the passkeys and devices again when the connection is back, though they do not come over it', async () => {
    let up = false;
    let fetched = 0;
    vi.stubGlobal('fetch', async () => {
      fetched += 1;
      if (!up) throw new TypeError('Failed to fetch');
      const devices = [{ device: 'My phone', sessions: 1, tokens: 0, current: true }];
      return new Response(JSON.stringify({ passkeys: [], devices }), {
        headers: { 'Content-Type': 'application/json' },
      });
    });
    let say: (state: ConnectionState) => void = () => {};
    const onState = (fn: typeof say) => {
      say = fn;
      fn('offline');
      return () => {};
    };
    const node = await mount(createElement(Settings.SettingsPage, { request: engine, connection: { onState } }));
    expect(node.textContent).toContain("Couldn't load passkeys and devices: Failed to fetch");
    up = true;
    await act(async () => say('connecting'));
    expect(fetched).toBe(1);
    await act(async () => say('ready'));
    await act(async () => void (await new Promise((r) => setTimeout(r, 0))));
    expect(node.textContent).toContain('My phone');
    expect(node.textContent).not.toContain('Failed to fetch');
    // Nothing failed now, so a later reconnect leaves the list on screen alone.
    await act(async () => say('ready'));
    expect(fetched).toBe(2);
  });

  it('asks once when the engine refuses a load, and leaves the next ask to Retry', async () => {
    vi.stubGlobal('fetch', vi.fn());
    let asked = 0;
    const request = ((method: string) => {
      if (method !== 'config.fields') return new Promise(() => {});
      asked += 1;
      return Promise.reject(new RequestError('unavailable', 'The settings file is unreadable.'));
    }) as Request;
    const desktop = { openSettingsFile: () => {}, engineInfo: () => new Promise<never>(() => {}) };
    const node = await mount(createElement(Settings.SettingsPage, { request, desktop }));
    expect(node.textContent).toContain("Couldn't load settings: The settings file is unreadable.");
    expect(asked).toBe(1);
  });

  it("shows the app's recent folders that failed to load, with the reason", async () => {
    const request = ((method: string) => {
      if (method === 'session.live') return Promise.resolve({ roots: ['/work'] });
      if (method === 'projects.list') return Promise.resolve({ projects: [] });
      return new Promise(() => {});
    }) as Request;
    const desktop = {
      recentFolders: async () => {
        throw new Error('the list is unreadable');
      },
      chooseFolder: async () => undefined,
    };
    const node = await mount(
      createElement(Home.HomePage, { request, desktop, onStart: async () => {}, startMode: 'code' }),
    );
    expect(node.textContent).toContain("Couldn't load recent folders: the list is unreadable");
  });
});

describe('a conversation the page does not hear from', () => {
  it('says why in place of the spinner, and asks for it again on Try again', async () => {
    const attached: string[] = [];
    const conversations = {
      subscribe: () => () => {},
      get: () => undefined,
      resets: () => 0,
      attach: async (id: string) => void attached.push(id),
    } as never;
    const connection = { onEvent: () => () => {}, onState: () => () => {}, offers: () => false, request: engine };
    const went: string[] = [];
    const page = (message?: string) =>
      createElement(Conversation, {
        connection: connection as never,
        conversations,
        sessionId: 's1',
        ...(message ? { stopped: { message } } : {}),
        onGo: (route) => void went.push(route.page),
      });
    expect((await mount(page())).textContent).toContain('Opening the conversation…');
    const node = await mount(page('It stopped trying.'));
    expect(node.textContent).toContain('It stopped trying.');
    expect(node.textContent).not.toContain('Opening the conversation…');
    const press = (label: string) =>
      act(async () => {
        const button = node.querySelectorAll('button').find((b) => b.textContent === label);
        button?.dispatchEvent(new FakeEvent('click'));
      });
    await press('Try again');
    expect(attached).toEqual(['s1']);
    // Asking again may never help (a damaged one stays damaged), so there is another way on.
    await press('Conversations');
    expect(went).toEqual(['sessions']);
  });
});
