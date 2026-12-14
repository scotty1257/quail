import { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Request } from '../web/src/views/page';
import { type FakeNode, installFakeWindow } from './fake-dom';

/*
 * Today's briefing chip in a running page: React's client renderer on a fake document, so home loads its folders
 * before the chip is pressed. The chips and the composer are stand-ins that keep their props; the test presses the
 * chip by calling its handler, as a click would.
 */

const seen = vi.hoisted(() => ({
  briefing: undefined as (() => void) | undefined,
  onDraftChange: undefined as ((text: string, images: string[]) => void) | undefined,
}));

vi.mock('../web/src/views/Brand', async (original) => ({
  ...(await original<typeof import('../web/src/views/Brand')>()),
  SuggestionChips: (props: { onBriefing: () => void }) => {
    seen.briefing = props.onBriefing;
    return null;
  },
}));

vi.mock('../web/src/views/Composer', () => ({
  Composer: (props: { onDraftChange?: (text: string, images: string[]) => void }) => {
    seen.onDraftChange = props.onDraftChange;
    return null;
  },
}));

// The model picker's dialog, closed here, looks itself up with CSS.escape, which the fake document does not have.
vi.mock('../web/src/views/ModelPicker', async (original) => ({
  ...(await original<typeof import('../web/src/views/ModelPicker')>()),
  ModelPicker: () => null,
}));

const win = installFakeWindow();
let createRoot: typeof import('react-dom/client').createRoot;
let HomePage: typeof import('../web/src/views/Home').HomePage;
const mounted: { root: Root; node: FakeNode }[] = [];

beforeAll(async () => {
  ({ createRoot } = await import('react-dom/client'));
  ({ HomePage } = await import('../web/src/views/Home'));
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

/** An engine with one folder and no projects; the model list never answers, as home does not wait for it. */
const request = ((method: string) => {
  if (method === 'session.live') return Promise.resolve({ roots: ['/work'] });
  if (method === 'projects.list') return Promise.resolve({ projects: [] });
  return new Promise(() => {});
}) as Request;

/** Home, loaded, with its pickers on Code, recording every start it asks for. */
async function home() {
  const starts: unknown[][] = [];
  const node = win.document.createElement('div');
  win.document.body.appendChild(node);
  const root = createRoot(node as unknown as Element);
  mounted.push({ root, node });
  const onStart = async (...args: unknown[]) => {
    starts.push(args);
  };
  await act(async () => root.render(createElement(HomePage, { request, onStart, startMode: 'code' })));
  return starts;
}

describe("home's briefing chip", () => {
  it("opens today's briefing: a chat in the first folder, whatever the pickers say", async () => {
    const starts = await home();
    await act(async () => seen.briefing?.());
    expect(starts).toEqual([[{ cwd: '/work', mode: 'chat', today: true, fromRoot: true }, undefined]]);
  });

  it('carries what is in the box into the briefing, unsent, so nothing typed is lost', async () => {
    const starts = await home();
    seen.onDraftChange?.('half a thought', []);
    await act(async () => seen.briefing?.());
    expect(starts[0]?.[1]).toEqual({ text: 'half a thought', images: [], send: false });
  });
});
