import { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { forgetModels } from '../web/src/modelpicker';
import type { ThinkLevel } from '../web/src/store';
import type { Request } from '../web/src/views/page';
import { type FakeNode, installFakeWindow } from './fake-dom';

/* The Thinking menu on the home page: the level the next conversation starts at, for the model and mode picked there. */

type Menu = { status: { think?: unknown; thinkLevels?: string[] }; onPick: (level: ThinkLevel) => void };
const seen = vi.hoisted(() => ({
  menu: undefined as unknown,
  pickModel: undefined as ((id: string) => void) | undefined,
  pickMode: undefined as ((mode: string) => void) | undefined,
}));

vi.mock('@astryxdesign/core/Selector', () => ({
  Selector: (props: { label: string; onChange: (v: string) => void }) => {
    if (props.label === 'Mode') seen.pickMode = props.onChange;
    return null;
  },
}));
vi.mock('../web/src/views/ThinkMenu', () => ({
  ThinkMenu: (props: unknown) => {
    seen.menu = props;
    return null;
  },
}));
vi.mock('../web/src/views/Composer', () => ({ Composer: (props: { footer: unknown }) => props.footer }));
vi.mock('../web/src/views/ModelPicker', async (original) => ({
  ...(await original<typeof import('../web/src/views/ModelPicker')>()),
  ModelPicker: (props: { onPick: (id: string) => void }) => {
    seen.pickModel = props.onPick;
    return null;
  },
}));

const win = installFakeWindow();
let createRoot: typeof import('react-dom/client').createRoot;
let HomePage: typeof import('../web/src/views/Home').HomePage;
const mounted: { root: Root; node: FakeNode }[] = [];
/** What the fake engine has saved per model, what it was asked to set, and the refusal it gives, when a test sets one. */
let saved: Record<string, ThinkLevel>;
let sets: unknown[];
let refusal: string | undefined;

beforeAll(async () => {
  ({ createRoot } = await import('react-dom/client'));
  ({ HomePage } = await import('../web/src/views/Home'));
});
beforeEach(() => {
  saved = {};
  sets = [];
  refusal = undefined;
  seen.menu = undefined;
  forgetModels();
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {} });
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

const LEVELS = ['off', 'low', 'medium', 'high'];
const answer = ({ model, mode }: { model: string; mode: string }) => ({
  think: saved[model] ?? (mode === 'code' ? 'high' : false),
  thinkLevels: LEVELS,
});
const request = (async (method: string, params: { model: string; mode: string; level: ThinkLevel }) => {
  if (method === 'session.live') return { roots: ['/work'] };
  if (method === 'projects.list') return { projects: [] };
  if (method === 'models.list') {
    return { models: [{ id: 'local/a' }, { id: 'local/b' }], defaults: { chat: 'local/a', code: 'local/a' } };
  }
  if (method === 'thinking.get') return answer(params);
  if (method === 'thinking.set') {
    if (refusal) throw new Error(refusal);
    sets.push(params);
    saved[params.model] = params.level;
    return answer(params);
  }
  return new Promise(() => {});
}) as unknown as Request;

const settle = () => act(async () => new Promise<void>((resolve) => setTimeout(resolve, 0)));
const menu = () => seen.menu as Menu | undefined;

async function home() {
  const node = win.document.createElement('div');
  win.document.body.appendChild(node);
  const root = createRoot(node as unknown as Element);
  mounted.push({ root, node });
  await act(async () => root.render(createElement(HomePage, { request, onStart: async () => {}, startMode: 'chat' })));
  await settle();
  return node;
}

describe("home's Thinking menu", () => {
  it('shows the level a conversation started now would have, and follows the mode and the model', async () => {
    saved['local/b'] = 'medium';
    await home();
    expect(menu()?.status).toMatchObject({ think: false, thinkLevels: LEVELS });
    await act(async () => seen.pickMode?.('code'));
    await settle();
    expect(menu()?.status.think).toBe('high');
    await act(async () => seen.pickModel?.('local/b'));
    await settle();
    expect(menu()?.status.think).toBe('medium');
  });

  it('sets the picked level for the model, and keeps showing it in another mode', async () => {
    await home();
    await act(async () => menu()?.onPick('low'));
    await settle();
    expect(sets).toEqual([{ model: 'local/a', mode: 'chat', level: 'low' }]);
    expect(menu()?.status.think).toBe('low');
    await act(async () => seen.pickMode?.('code'));
    await settle();
    expect(menu()?.status.think).toBe('low');
  });

  it('says why a level was not set, and keeps the old one', async () => {
    refusal = 'local/a takes off, on';
    const node = await home();
    await act(async () => menu()?.onPick('low'));
    await settle();
    expect(node.textContent).toContain(refusal);
    expect(menu()?.status.think).toBe(false);
  });
});
