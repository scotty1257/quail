import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RecentFolder } from '../web/src/desktop';
import { readGreetingName, writeGreetingName } from '../web/src/greeting';
import { HOME_START_KEY, readHomeStart, rememberHomeStart } from '../web/src/homestart';
import type { Request } from '../web/src/views/page';
import { type FakeNode, installFakeWindow } from './fake-dom';

/*
 * Home's pickers open on the mode and folder the last conversation was started with, across a relaunch. The pickers
 * and the composer are stand-ins that keep their props, so a test reads what is chosen and sends as Enter would.
 */

type Picker = { value: string; onChange: (v: string) => void; options: { value: string }[] };
const seen = vi.hoisted(() => ({
  pickers: {} as Record<string, unknown>,
  send: undefined as ((text: string, images: string[]) => Promise<void>) | undefined,
}));

vi.mock('@astryxdesign/core/Selector', () => ({
  Selector: (props: { label: string }) => {
    seen.pickers[props.label] = props;
    return null;
  },
}));
vi.mock('../web/src/views/Composer', () => ({
  Composer: (props: { onSend: NonNullable<typeof seen.send>; footer: unknown }) => {
    seen.send = props.onSend;
    return props.footer;
  },
}));
vi.mock('../web/src/views/ModelPicker', async (original) => ({
  ...(await original<typeof import('../web/src/views/ModelPicker')>()),
  ModelPicker: () => null,
}));

const win = installFakeWindow();
let createRoot: typeof import('react-dom/client').createRoot;
let HomePage: typeof import('../web/src/views/Home').HomePage;
const mounted: { root: Root; node: FakeNode }[] = [];
const saved = new Map<string, string>();
const storage = {
  getItem: (k: string) => saved.get(k) ?? null,
  setItem: (k: string, v: string) => void saved.set(k, v),
};

beforeAll(async () => {
  ({ createRoot } = await import('react-dom/client'));
  ({ HomePage } = await import('../web/src/views/Home'));
});
beforeEach(() => {
  saved.clear();
  live = {};
  seen.pickers = {};
  vi.stubGlobal('localStorage', storage);
});
afterEach(async () => {
  for (const { root, node } of mounted.splice(0)) {
    await act(async () => root.unmount());
    node.parentNode?.removeChild(node);
  }
});
afterAll(() => {
  vi.unstubAllGlobals();
});

const picker = (label: string) => seen.pickers[label] as Picker | undefined;

/** What session.live adds for one test: the owner's name. */
let live: { userName?: string } = {};

const request = ((method: string) => {
  if (method === 'session.live') return Promise.resolve({ roots: ['/work'], sessions: [], ...live });
  if (method === 'projects.list') return Promise.resolve({ projects: [{ name: 'site', path: '/srv/site' }] });
  return new Promise(() => {});
}) as Request;

async function home(props: { recent?: () => Promise<RecentFolder[]>; startMode?: 'code' | 'chat' } = {}) {
  const starts: unknown[] = [];
  const node = win.document.createElement('div');
  win.document.body.appendChild(node);
  const root = createRoot(node as unknown as Element);
  mounted.push({ root, node });
  const { recent, startMode } = props;
  const desktop = recent && { recentFolders: recent, chooseFolder: async () => undefined };
  const onStart = async (o: unknown) => void starts.push(o);
  await act(async () => root.render(createElement(HomePage, { request, onStart, desktop, startMode })));
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  return starts;
}

const folder = (path: string): RecentFolder => ({ path, mode: 'code', openedAt: 1 });
const lastStarted = (o: Parameters<typeof rememberHomeStart>[1]) => rememberHomeStart(storage, o);

describe('home opens where the last conversation was started', () => {
  it('in the app: its mode, and its folder while that is still a recent one', async () => {
    lastStarted({ mode: 'code', cwd: '/Users/me/site' });
    const starts = await home({ recent: async () => [folder('/Users/me/notes'), folder('/Users/me/site')] });
    expect(picker('Mode')?.value).toBe('code');
    expect(picker('Project')?.value).toBe('/Users/me/site');
    await act(async () => seen.send?.('hi', []));
    expect(starts).toEqual([{ cwd: '/Users/me/site', mode: 'code', fromRoot: false }]);
  });

  it('with no project when the folder is gone from the list, or the list could not be read', async () => {
    lastStarted({ mode: 'work', cwd: '/Users/me/site' });
    await home({ recent: async () => [folder('/Users/me/notes')] });
    expect(picker('Mode')?.value).toBe('work');
    expect(picker('Project')?.value).toBe('');
    await home({ recent: async () => Promise.reject(new Error('unreadable')) });
    expect(picker('Project')?.value).toBe('');
  });

  it('on quail web: its project, while the server still has it', async () => {
    lastStarted({ mode: 'code', cwd: '/srv/site' });
    await home();
    expect(picker('Project')?.value).toBe('/srv/site');
    lastStarted({ mode: 'code', cwd: '/srv/gone' });
    await home();
    expect(picker('Project')?.value).toBe('');
  });

  it('while the folders load it shows the folder, and refuses a send rather than open it unchecked', async () => {
    lastStarted({ mode: 'code', cwd: '/Users/me/site' });
    const starts = await home({ recent: () => new Promise(() => {}) });
    expect(picker('Project')?.value).toBe('/Users/me/site');
    expect(picker('Project')?.options.map((o) => o.value)).toContain('/Users/me/site');
    await expect(seen.send?.('hi', [])).rejects.toThrow('Quail is still loading. Send again in a moment.');
    expect(starts).toEqual([]);
  });

  it('gives way to what is picked, and to a mode home is opened in', async () => {
    lastStarted({ mode: 'code', cwd: '/srv/site' });
    await home();
    await act(async () => picker('Project')?.onChange(''));
    expect(picker('Project')?.value).toBe('');
    await home({ startMode: 'chat' });
    expect(picker('Mode')?.value).toBe('chat');
  });
});

describe('the large greeting', () => {
  const text = () => mounted.at(-1)?.node.textContent ?? '';

  it('is a greeting and the name from config.toml, which this browser remembers for the next visit', async () => {
    live = { userName: 'Scotty' };
    await home();
    expect(text()).toMatch(
      /(Hello|Hi|Hello again|Welcome back|Good to see you|[Mm]orning|[Aa]fternoon|[Ee]vening), Scotty/,
    );
    expect(readGreetingName(storage)).toBe('Scotty');
  });

  it('drops a remembered name once the engine says none is set', async () => {
    writeGreetingName('Scotty', storage);
    await home();
    expect(text()).not.toContain('Scotty');
    expect(readGreetingName(storage)).toBeUndefined();
  });
});

describe('the remembered start', () => {
  it('is written by the one place that opens conversations, in the mode the engine opened it in', () => {
    const main = readFileSync(join(import.meta.dirname, '../web/src/main.tsx'), 'utf8');
    expect(main).toContain('rememberHomeStart(browserStorage(), { ...params, mode, fromRoot });');
  });

  it('leaves out a folder nobody chose, and is untouched by the briefing', () => {
    lastStarted({ mode: 'code', cwd: '/Users/me', fromRoot: true });
    expect(readHomeStart(storage)).toEqual({ mode: 'code' });
    lastStarted({ mode: 'chat', cwd: '/Users/me', fromRoot: true, today: true });
    expect(readHomeStart(storage)).toEqual({ mode: 'code' });
  });

  it('is a chat with no folder when nothing readable is stored', () => {
    const refusing = {
      getItem: () => {
        throw new Error('blocked');
      },
    };
    expect(readHomeStart(undefined)).toEqual({ mode: 'chat' });
    expect(readHomeStart(refusing)).toEqual({ mode: 'chat' });
    for (const bad of ['{', 'null', '7', '{"mode":"root"}', '{"cwd":"/x"}']) {
      saved.set(HOME_START_KEY, bad);
      expect(readHomeStart(storage), bad).toEqual({ mode: 'chat' });
    }
    saved.set(HOME_START_KEY, '{"mode":"code","cwd":7}');
    expect(readHomeStart(storage)).toEqual({ mode: 'code' });
  });
});
