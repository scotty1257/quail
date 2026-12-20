import { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ExtensionsList } from '../src/engine/protocol/results';
import type { Request } from '../web/src/views/page';
import { FakeEvent, type FakeNode, installFakeWindow } from './fake-dom';
import { extensionsList, serverRow } from './fake-extensions';

/*
 * The Extensions page in a running page: React's client renderer on a fake document, with an engine that answers by
 * method name and records every call, so a test presses a switch or a button and reads what was asked.
 */

let win = installFakeWindow();
let createRoot: typeof import('react-dom/client').createRoot;
let Extensions: typeof import('../web/src/views/Extensions');
const mounted: { root: Root; node: FakeNode }[] = [];

beforeAll(async () => {
  ({ createRoot } = await import('react-dom/client'));
  Extensions = await import('../web/src/views/Extensions');
});

beforeEach(() => {
  win = installFakeWindow();
  vi.stubGlobal('CSS', { supports: () => false, escape: (s: string) => s });
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
});

afterEach(async () => {
  for (const { root, node } of mounted.splice(0)) {
    await act(async () => root.unmount());
    node.parentNode?.removeChild(node);
  }
  vi.unstubAllGlobals();
});

/** Lets pending promises and the renders they cause settle. */
const settle = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

/** An answer for a method: a value, or a function of the params; a thrown Error is the engine refusing. */
type Answer = unknown | ((params: Record<string, unknown>) => unknown);

/**
 * A fake engine: `answers` by method name (extensions.list defaults to the operator's list), every call recorded in
 * order. An answer that throws rejects the request with its message, as Connection.request does.
 */
function fakeEngine(answers: Record<string, Answer> = {}) {
  const calls: [string, Record<string, unknown>][] = [];
  const request = (async (method: string, params: Record<string, unknown>) => {
    calls.push([method, params]);
    const answer = method in answers ? answers[method] : method === 'extensions.list' ? extensionsList() : {};
    return typeof answer === 'function' ? (answer as (p: Record<string, unknown>) => unknown)(params) : answer;
  }) as unknown as Request;
  return { request, calls, methods: () => calls.map(([m]) => m) };
}

/** Mounts the page on `request` and waits for its list. */
async function mountPage(request: Request): Promise<FakeNode> {
  const node = win.document.createElement('div');
  win.document.body.appendChild(node);
  const root = createRoot(node as unknown as Element);
  mounted.push({ root, node });
  await act(async () => root.render(createElement(Extensions.ExtensionsPage, { request })));
  await settle();
  return node;
}

/** The switch labelled `name`. */
function switchNamed(node: FakeNode, name: string): FakeNode {
  const label = node.querySelectorAll('label').find((l) => l.textContent === name);
  const id = label?.getAttribute('for');
  const input = node.querySelectorAll('input').find((i) => i.getAttribute('id') === id);
  if (!input) throw new Error(`no switch named ${name}`);
  return input;
}

/** The button whose words are `words`. */
function buttonNamed(node: FakeNode, words: string): FakeNode {
  const button = node.querySelectorAll('button').find((b) => b.textContent === words);
  if (!button) throw new Error(`no button ${words}`);
  return button;
}

/** Flips a switch as a click on it does: the box's checked state changes, then the click reaches React. */
async function flip(input: FakeNode) {
  const box = input as unknown as { checked: boolean };
  box.checked = !box.checked;
  await act(async () => void input.dispatchEvent(new FakeEvent('click')));
  await settle();
}

/** Presses a button and lets what it starts settle. */
async function press(button: FakeNode) {
  await act(async () => void button.dispatchEvent(new FakeEvent('click')));
  await settle();
}

describe('the switches', () => {
  it('turn a skill off with its <origin>/<name> id, then reload the list and say when it applies', async () => {
    const engine = fakeEngine();
    const node = await mountPage(engine.request);
    expect(engine.methods()).toEqual(['extensions.list']);
    await flip(switchNamed(node, 'Use the pdf skill'));
    expect(engine.calls[1]).toEqual(['extensions.enable', { kind: 'skill', id: 'user/pdf', enabled: false }]);
    expect(engine.methods()[2]).toBe('extensions.list');
    expect(node.textContent).toContain('Changes apply to your next conversation.');
  });

  it('turn a server on by its name, and a plugin on by its id', async () => {
    const list = extensionsList({ servers: [serverRow({ enabled: false })] });
    const engine = fakeEngine({ 'extensions.list': list });
    const node = await mountPage(engine.request);
    await flip(switchNamed(node, 'Use the github server'));
    await flip(switchNamed(node, 'Use the superpowers plugin'));
    const enables = engine.calls.filter(([m]) => m === 'extensions.enable').map(([, p]) => p);
    expect(enables).toEqual([
      { kind: 'server', id: 'github', enabled: true },
      { kind: 'plugin', id: 'superpowers@market', enabled: true },
    ]);
  });

  it("show the engine's refusal, and go back to how they were", async () => {
    const engine = fakeEngine({
      'extensions.enable': () => {
        throw new Error('extensions.json is not valid JSON; fix it by hand.');
      },
    });
    const node = await mountPage(engine.request);
    const box = switchNamed(node, 'Use the pdf skill');
    await flip(box);
    expect(node.textContent).toContain('extensions.json is not valid JSON; fix it by hand.');
    expect((box as unknown as { checked: boolean }).checked).toBe(true);
    expect(node.textContent).not.toContain('Changes apply to your next conversation.');
  });
});

describe('Restart servers', () => {
  it('asks the engine to restart, and shows how each server runs now', async () => {
    const engine = fakeEngine({
      'extensions.restart': {
        servers: [
          { name: 'github', state: 'running', tools: 3, resources: 0, prompts: 0, warnings: [] },
          { name: 'db', state: 'failed', error: 'npx not found', tools: 0, resources: 0, prompts: 0, warnings: [] },
        ],
      },
    });
    const node = await mountPage(engine.request);
    await press(buttonNamed(node, 'Restart servers'));
    expect(engine.calls[1]).toEqual(['extensions.restart', {}]);
    expect(node.textContent).toContain('github: Running · 3 tools');
    expect(node.textContent).toContain('db: Failed: npx not found');
  });
});

describe('a browser', () => {
  it('gets no switch and no button to press', async () => {
    const list: ExtensionsList = extensionsList({ canEdit: false, mcpAvailable: false });
    const node = await mountPage(fakeEngine({ 'extensions.list': list }).request);
    expect(node.querySelectorAll('input').filter((i) => i.getAttribute('role') === 'switch')).toEqual([]);
    expect(node.querySelectorAll('button')).toEqual([]);
    expect(node.textContent).toContain('Editing happens in the Quail desktop app.');
  });
});

describe('a list that fails to load', () => {
  it('says why, with a Retry that asks again', async () => {
    let fail = true;
    const engine = fakeEngine({
      'extensions.list': () => {
        if (fail) throw new Error('the engine did not answer');
        return extensionsList();
      },
    });
    const node = await mountPage(engine.request);
    expect(node.textContent).toContain("Couldn't load extensions: the engine did not answer");
    fail = false;
    await press(buttonNamed(node, 'Retry'));
    expect(engine.methods()).toEqual(['extensions.list', 'extensions.list']);
    expect(node.textContent).toContain('pdf');
  });
});
