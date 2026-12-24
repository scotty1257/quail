import { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ExtensionsList } from '../src/engine/protocol/results';
import { type ConnectionState, RequestError } from '../web/src/connection';
import { type Request, TYPED_SINCE_TEXT } from '../web/src/views/page';
import { FakeEvent, type FakeNode, installFakeWindow } from './fake-dom';
import { extensionsList, pluginRow, serverRow, skillRow } from './fake-extensions';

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
      unobserve() {}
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

/** A connection that is ready, and a way to lose it and get it back. */
function fakeConnection() {
  const told = new Set<(state: ConnectionState) => void>();
  const say = (state: ConnectionState) => act(async () => told.forEach((fn) => void fn(state)));
  return {
    onState: (fn: (state: ConnectionState) => void) => {
      told.add(fn);
      fn('ready');
      return () => void told.delete(fn);
    },
    async dropAndReturn() {
      await say('offline');
      await say('ready');
      await settle();
    },
  };
}

/** Mounts the page on `request` and waits for its list. */
async function mountPage(request: Request, connection?: ReturnType<typeof fakeConnection>): Promise<FakeNode> {
  const node = win.document.createElement('div');
  win.document.body.appendChild(node);
  const root = createRoot(node as unknown as Element);
  mounted.push({ root, node });
  await act(async () => root.render(createElement(Extensions.ExtensionsPage, { request, connection })));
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

/** The page's section whose heading has the id `id` (extensions-skills, extensions-servers, extensions-plugins). */
function section(node: FakeNode, id: string): FakeNode {
  const found = node.querySelectorAll('section').find((s) => s.getAttribute('aria-labelledby') === id);
  if (!found) throw new Error(`no section ${id}`);
  return found;
}
const skills = (node: FakeNode) => section(node, 'extensions-skills');
const servers = (node: FakeNode) => section(node, 'extensions-servers');

/** Presses a form's Save, which submits its form (the fake document doesn't, so this sends the submit). */
async function pressSave(node: FakeNode) {
  const form = buttonNamed(node, 'Save').closest('form');
  if (!form) throw new Error('Save is in no form');
  await act(async () => void form.dispatchEvent(new FakeEvent('submit')));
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

describe('a switch whose answer was lost with the connection', () => {
  const DROPPED = 'The connection dropped.';
  const APPLIES = 'Changes apply to your next conversation.';
  const NAMES = { skill: 'Use the pdf skill', server: 'Use the github server', plugin: 'Use the superpowers plugin' };
  type Kind = keyof typeof NAMES;

  /** The page on an engine whose every change loses its answer, once it is made or, for the kinds in `unmade`, before. */
  async function losing(unmade: Kind[] = []) {
    const on = { skill: true, server: true, plugin: false };
    let works = false;
    const engine = fakeEngine({
      'extensions.list': () =>
        extensionsList({
          skills: [skillRow({ enabled: on.skill })],
          servers: [serverRow({ enabled: on.server })],
          plugins: [pluginRow({ enabled: on.plugin })],
        }),
      'extensions.enable': ({ kind, enabled }: { kind: Kind; enabled: boolean }) => {
        if (works || !unmade.includes(kind)) on[kind] = enabled;
        if (!works) throw new Error(DROPPED);
        return { enabled };
      },
    });
    const connection = fakeConnection();
    const node = await mountPage(engine.request, connection);
    return {
      node,
      connection,
      press: (kind: Kind) => flip(switchNamed(node, NAMES[kind])),
      isOn: (kind: Kind) => (switchNamed(node, NAMES[kind]) as unknown as { checked: boolean }).checked,
      /** From now on the engine makes each change and its answer arrives. */
      works: () => {
        works = true;
      },
    };
  }

  it.each([
    ['skill', false],
    ['server', false],
    ['plugin', true],
  ] as const)('shows a %s as it was saved once the connection is back, and says when it applies', async (kind, now) => {
    const page = await losing();
    await page.press(kind);
    expect(page.node.textContent).toContain(DROPPED);
    await page.connection.dropAndReturn();
    expect(page.isOn(kind)).toBe(now);
    expect(page.node.textContent).not.toContain(DROPPED);
    expect(page.node.textContent).toContain(APPLIES);
  });

  it('still says the connection dropped when the change never reached the engine', async () => {
    const page = await losing(['skill']);
    await page.press('skill');
    await page.connection.dropAndReturn();
    expect(page.isOn('skill')).toBe(true);
    expect(page.node.textContent).toContain(DROPPED);
    expect(page.node.textContent).not.toContain(APPLIES);
  });

  it.each(['skill', 'server', 'plugin'] as const)(
    'no longer says so once the %s was pressed again and it worked',
    async (kind) => {
      const page = await losing([kind]);
      const was = page.isOn(kind);
      await page.press(kind);
      await page.connection.dropAndReturn();
      expect(page.node.textContent).toContain(DROPPED);
      page.works();
      await page.press(kind);
      expect(page.isOn(kind)).toBe(!was);
      expect(page.node.textContent).not.toContain(DROPPED);
      expect(page.node.textContent).toContain(APPLIES);
    },
  );

  it('says so until each switch that failed was pressed again', async () => {
    const page = await losing(['skill', 'plugin']);
    await page.press('skill');
    await page.press('plugin');
    page.works();
    await page.press('skill');
    expect(page.node.textContent).toContain(DROPPED);
    await page.press('plugin');
    expect(page.node.textContent).not.toContain(DROPPED);
  });

  it('says both when one of two changes was made', async () => {
    const page = await losing(['skill']);
    await page.press('skill');
    await page.press('plugin');
    await page.connection.dropAndReturn();
    expect([page.isOn('skill'), page.isOn('plugin')]).toEqual([true, true]);
    expect(page.node.textContent).toContain(DROPPED);
    expect(page.node.textContent).toContain(APPLIES);
  });
});

/** Something a fake engine waits for (`opened`) until the test calls `open`. */
function gate() {
  let open = () => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
}

describe('a new item whose save lost its answer with the connection', () => {
  const DROPPED = 'The connection dropped.';
  type Saved = Record<string, unknown> & { name: string };

  /**
   * The page on an engine that loses the answer to a save: `made` turns what was sent into what it holds afterwards,
   * or undefined when the save never reached it. What it is asked meanwhile waits until it is back: `answerAsked`
   * answers for the item, and `comeBack` then takes the later saves too, and makes what it doesn't hold yet.
   */
  async function losing(made: (sent: Saved) => Saved | undefined) {
    const held: { skill?: Saved; server?: Saved } = {};
    const [isBack, takesSaves] = [gate(), gate()];
    let isLost = false;
    const save = (kind: 'skill' | 'server') => async (sent: Saved) => {
      if (!isLost) {
        isLost = true;
        held[kind] = made(sent);
        throw new RequestError('offline', DROPPED);
      }
      await takesSaves.opened;
      if (held[kind] && sent.create)
        throw new RequestError('invalid', `There is already one named ${sent.name}; pick another name.`);
      held[kind] = sent;
      return {};
    };
    const engine = fakeEngine({
      'extensions.skill.save': save('skill'),
      'extensions.mcp.save': save('server'),
      'extensions.get': async ({ kind }: { kind: 'skill' | 'server' }) => {
        await isBack.opened;
        const item = held[kind];
        if (!item) throw new RequestError('notFound', 'There is no such item.');
        const { name, create, ...rest } = item;
        return kind === 'skill' ? { kind, name, file: '~/f', editable: true, ...rest } : { kind, name, server: rest };
      },
      'extensions.list': () =>
        extensionsList({
          skills: [skillRow(), ...(held.skill ? [skillRow({ name: held.skill.name })] : [])],
          servers: [serverRow(), ...(held.server ? [serverRow({ name: held.server.name })] : [])],
        }),
    });
    const node = await mountPage(engine.request);
    const answerAsked = async () => {
      isBack.open();
      await settle();
    };
    return {
      node,
      engine,
      answerAsked,
      comeBack: async () => {
        await answerAsked();
        takesSaves.open();
        await settle();
      },
    };
  }

  async function saveSkill(node: FakeNode) {
    await press(buttonNamed(node, 'Add a skill'));
    await type(node, 'Name', 'pdf-tools');
    await type(node, 'Description', 'Read PDFs');
    await type(node, 'Instructions', 'Use pdftotext.');
    await pressSave(node);
  }

  async function saveServer(node: FakeNode) {
    await press(buttonNamed(node, 'Add a server'));
    await type(node, 'Name', 'gh');
    await type(node, 'Command', 'npx');
    await type(node, 'Arguments', '-y\nserver-github');
    await type(node, 'Environment', 'B=$B\nA=$A');
    await pressSave(node);
  }

  it('closes the form of a skill that was made, and says so in a line that was there before', async () => {
    const page = await losing((sent) => sent);
    const line = skills(page.node).querySelector('.field-line');
    expect(line?.textContent).toBe('');
    await saveSkill(page.node);
    expect(page.node.textContent).toContain(DROPPED);
    expect(page.node.querySelector('form')).not.toBeNull();
    await page.comeBack();
    expect(page.node.querySelector('form')).toBeNull();
    expect(page.node.textContent).not.toContain(DROPPED);
    expect(line?.textContent).toBe('The pdf-tools skill was saved.');
    expect(switchNamed(page.node, 'Use the pdf-tools skill')).toBeDefined();
    expect(page.node.textContent).toContain('Changes apply to your next conversation.');
    // The line is about that save, so it goes when the next form opens.
    await press(buttonNamed(page.node, 'Add a skill'));
    expect(line?.textContent).toBe('');
  });

  it('closes the form of a server that was made, and offers Restart servers', async () => {
    const page = await losing((sent) => sent);
    await saveServer(page.node);
    expect(page.node.textContent).toContain(DROPPED);
    await page.comeBack();
    expect(page.node.querySelector('form')).toBeNull();
    expect(page.node.textContent).not.toContain(DROPPED);
    expect(page.node.textContent).toContain('Saved to config.toml. Restart servers to start it with these settings.');
    expect(switchNamed(page.node, 'Use the gh server')).toBeDefined();
  });

  it.each([
    ['skill', saveSkill, 'extensions.skill.save'],
    ['server', saveServer, 'extensions.mcp.save'],
  ] as const)('keeps the form of a %s that was not made, and its words, to save again', async (_kind, save, method) => {
    const page = await losing(() => undefined);
    await save(page.node);
    await page.comeBack();
    expect(page.node.querySelector('form')).not.toBeNull();
    expect(page.node.textContent).toContain(DROPPED);
    expect(page.node.textContent).not.toContain('Changes apply to your next conversation.');
    await pressSave(page.node);
    expect(paramsOf(page.engine.calls, method)).toHaveLength(2);
  });

  describe.each([
    ['skill', saveSkill, 'extensions.skill.save', 'Use the pdf-tools skill'],
    ['server', saveServer, 'extensions.mcp.save', 'Use the gh server'],
  ] as const)('Save on the form of a %s while the engine is away', (_kind, save, method, itsSwitch) => {
    it.each([
      ['made', (sent: Saved) => sent],
      ['lost', () => undefined],
    ])('can be pressed again, and ends with the form closed when the first save was %s', async (_fate, made) => {
      const page = await losing(made);
      await save(page.node);
      expect(buttonNamed(page.node, 'Save').getAttribute('aria-disabled')).not.toBe('true');
      expect(buttonNamed(page.node, 'Save').hasAttribute('disabled')).toBe(false);
      await pressSave(page.node);
      expect(paramsOf(page.engine.calls, method)).toHaveLength(2);
      await page.comeBack();
      expect(page.node.querySelector('form')).toBeNull();
      expect(page.node.textContent).not.toContain(DROPPED);
      expect(page.node.textContent).not.toContain('There is already');
      expect(switchNamed(page.node, itsSwitch)).toBeDefined();
    });

    it('is not called dropped again because the first save was not made', async () => {
      const page = await losing(() => undefined);
      await save(page.node);
      await pressSave(page.node);
      await page.answerAsked();
      expect(buttonNamed(page.node, 'Saving…')).toBeDefined();
      expect(page.node.textContent).not.toContain(DROPPED);
    });

    it('keeps the form when the first save was made and the words have changed since', async () => {
      const page = await losing((sent) => ({ ...sent, body: 'Another body', command: 'uvx' }));
      await save(page.node);
      await pressSave(page.node);
      await page.comeBack();
      expect(page.node.querySelector('form')).not.toBeNull();
      expect(page.node.textContent).toContain('There is already');
    });
  });

  it('still says why a save was refused when Enter was pressed again while it ran', async () => {
    const answered = gate();
    const engine = fakeEngine({
      'extensions.skill.save': async () => {
        await answered.opened;
        throw new RequestError('invalid', 'That name is reserved.');
      },
    });
    const node = await mountPage(engine.request);
    await saveSkill(node);
    await act(async () => void node.querySelector('form')?.dispatchEvent(new FakeEvent('submit')));
    answered.open();
    await settle();
    expect(paramsOf(engine.calls, 'extensions.skill.save')).toHaveLength(1);
    expect(node.textContent).toContain('That name is reserved.');
  });

  it('says that the name is taken when the item there holds something else', async () => {
    const skill = await losing((sent) => ({ ...sent, body: 'Another body' }));
    await saveSkill(skill.node);
    await skill.comeBack();
    expect(skill.node.querySelector('form')).not.toBeNull();
    expect(skill.node.textContent).toContain(
      'There is already a skill named pdf-tools, with other content. Pick another name, or cancel and edit that one.',
    );
    const server = await losing((sent) => ({ ...sent, command: 'uvx' }));
    await saveServer(server.node);
    await server.comeBack();
    expect(server.node.querySelector('form')).not.toBeNull();
    expect(server.node.textContent).toContain('There is already an MCP server named gh, with other settings.');
  });

  it('keeps what was typed after the connection dropped, and saves it in the item that was made', async () => {
    const page = await losing((sent) => sent);
    await saveSkill(page.node);
    await type(page.node, 'Instructions', 'Use pdftotext, then check it.');
    await page.comeBack();
    expect(page.node.querySelector('form')).not.toBeNull();
    expect(page.node.textContent).toContain('The pdf-tools skill was saved.');
    expect(page.node.textContent).toContain(TYPED_SINCE_TEXT);
    expect(page.node.textContent).not.toContain('There is already');
    await pressSave(page.node);
    expect(paramsOf(page.engine.calls, 'extensions.skill.save').at(-1)).toMatchObject({
      name: 'pdf-tools',
      body: 'Use pdftotext, then check it.',
      create: false,
    });
    expect(page.node.querySelector('form')).toBeNull();
  });

  it('does not call the name taken when Save was pressed again with more typed, and the first save was made', async () => {
    const page = await losing((sent) => sent);
    await saveSkill(page.node);
    await type(page.node, 'Instructions', 'Use pdftotext, then check it.');
    await pressSave(page.node);
    await page.comeBack();
    expect(page.node.textContent).toContain(TYPED_SINCE_TEXT);
    expect(page.node.textContent).not.toContain('There is already');
    expect(fieldNamed(page.node, 'Instructions').value).toBe('Use pdftotext, then check it.');
  });

  it('keeps a new name typed after the connection dropped', async () => {
    const renamed = await losing((sent) => sent);
    await saveSkill(renamed.node);
    await type(renamed.node, 'Name', 'pdf-kit');
    await renamed.comeBack();
    expect(renamed.node.querySelector('form')).not.toBeNull();
    expect(renamed.node.textContent).not.toContain('There is already');
    expect(renamed.node.textContent).toContain(
      'Saved as pdf-tools. Press Save again to add it under the new name too.',
    );
    await pressSave(renamed.node);
    expect(paramsOf(renamed.engine.calls, 'extensions.skill.save').at(-1)).toMatchObject({
      name: 'pdf-kit',
      create: true,
    });
  });

  it('leaves alone a form opened after that one was cancelled', async () => {
    const page = await losing((sent) => sent);
    await saveSkill(page.node);
    await press(buttonNamed(page.node, 'Cancel'));
    await press(buttonNamed(page.node, 'Add a server'));
    await page.comeBack();
    expect(page.node.querySelector('form')?.getAttribute('aria-label')).toBe('New MCP server');
  });
});

describe('words typed while a save is out', () => {
  /** An engine that answers a save when the test lets it. */
  async function slow(method: string, answers: Record<string, Answer> = {}) {
    const answered = gate();
    const engine = fakeEngine({ ...answers, [method]: () => answered.opened.then(() => ({})) });
    const node = await mountPage(engine.request);
    const answer = async () => {
      answered.open();
      await settle();
    };
    return { node, answer, saves: () => paramsOf(engine.calls, method) };
  }

  it('stay in the form of a new skill, which says so and saves them in that skill next', async () => {
    const page = await slow('extensions.skill.save');
    await press(buttonNamed(page.node, 'Add a skill'));
    await type(page.node, 'Name', 'pdf-tools');
    await type(page.node, 'Description', 'Read PDFs');
    await pressSave(page.node);
    await type(page.node, 'Instructions', 'Use pdftotext.');
    await page.answer();
    expect(fieldNamed(page.node, 'Instructions').value).toBe('Use pdftotext.');
    expect(page.node.textContent).toContain(TYPED_SINCE_TEXT);
    await pressSave(page.node);
    expect(page.saves()).toEqual([
      { name: 'pdf-tools', description: 'Read PDFs', body: '', create: true },
      { name: 'pdf-tools', description: 'Read PDFs', body: 'Use pdftotext.', create: false },
    ]);
    expect(page.node.querySelector('form')).toBeNull();
  });

  it('stay in the form of a new server too', async () => {
    const page = await slow('extensions.mcp.save');
    await press(buttonNamed(page.node, 'Add a server'));
    await type(page.node, 'Name', 'gh');
    await type(page.node, 'Command', 'npx');
    await pressSave(page.node);
    await type(page.node, 'Arguments', '-y');
    await page.answer();
    expect(page.node.textContent).toContain(TYPED_SINCE_TEXT);
    await pressSave(page.node);
    // The row has its switch by then, which the second save must not undo.
    expect(page.saves().map(({ args, create, enabled }) => ({ args, create, enabled }))).toEqual([
      { args: undefined, create: true, enabled: true },
      { args: ['-y'], create: false, enabled: undefined },
    ]);
    expect(page.node.querySelector('form')).toBeNull();
  });

  it('are not called unsaved once they are typed back', async () => {
    const page = await slow('extensions.skill.save');
    await press(buttonNamed(page.node, 'Add a skill'));
    await type(page.node, 'Name', 'pdf-tools');
    await type(page.node, 'Description', 'Read PDFs');
    await pressSave(page.node);
    await type(page.node, 'Description', 'Read PDFs well');
    await page.answer();
    expect(page.node.textContent).toContain(TYPED_SINCE_TEXT);
    await type(page.node, 'Description', 'Read PDFs');
    expect(page.node.textContent).not.toContain(TYPED_SINCE_TEXT);
  });

  it('go into the item the form made under an earlier name too', async () => {
    const page = await slow('extensions.skill.save');
    await press(buttonNamed(page.node, 'Add a skill'));
    await type(page.node, 'Name', 'one');
    await type(page.node, 'Description', 'Read PDFs');
    await pressSave(page.node);
    await type(page.node, 'Name', 'two');
    await page.answer();
    await act(async () => {
      buttonNamed(page.node, 'Save').closest('form')?.dispatchEvent(new FakeEvent('submit'));
      const name = fieldNamed(page.node, 'Name');
      name.value = 'one';
      name.dispatchEvent(new FakeEvent('input'));
    });
    await settle();
    await pressSave(page.node);
    expect(page.saves().map(({ name, create }) => [name, create])).toEqual([
      ['one', true],
      ['two', true],
      ['one', false],
    ]);
  });

  it('do not keep the form when they were taken back', async () => {
    const page = await slow('extensions.skill.save');
    await press(buttonNamed(page.node, 'Add a skill'));
    await type(page.node, 'Name', 'pdf-tools');
    await type(page.node, 'Description', 'Read PDFs');
    await pressSave(page.node);
    await type(page.node, 'Description', 'Read PDFs well');
    await type(page.node, 'Description', 'Read PDFs');
    await page.answer();
    expect(page.node.querySelector('form')).toBeNull();
  });
});

describe('Restart servers', () => {
  it('says that they restarted in an element that was there before, in new text each time', async () => {
    const engine = fakeEngine({ 'extensions.restart': { servers: [] } });
    const node = await mountPage(engine.request);
    const line = servers(node).querySelector('.field-line') as FakeNode;
    expect(line?.getAttribute('role')).toBe('status');
    expect(line.textContent).toBe('');
    await press(buttonNamed(node, 'Restart servers'));
    const first = line.childNodes[0];
    expect(line.textContent).toBe('Servers restarted. None is set to run.');
    await press(buttonNamed(node, 'Restart servers'));
    expect(line.textContent).toBe('Servers restarted. None is set to run.');
    expect(line.childNodes[0] === first).toBe(false);
  });

  it('no longer says why a restart failed once another one worked', async () => {
    let isUp = false;
    const engine = fakeEngine({
      'extensions.restart': () => {
        if (!isUp) throw new Error('The connection dropped.');
        return { servers: [] };
      },
    });
    const node = await mountPage(engine.request);
    await press(buttonNamed(node, 'Restart servers'));
    expect(node.textContent).toContain('The connection dropped.');
    isUp = true;
    await press(buttonNamed(node, 'Restart servers'));
    expect(node.textContent).toContain('Servers restarted.');
    expect(node.textContent).not.toContain('The connection dropped.');
  });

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

/** The field labelled `name`: an input or a textarea. */
function fieldNamed(node: FakeNode, name: string): FakeNode {
  const label = node.querySelectorAll('label').find((l) => l.textContent === name);
  const id = label?.getAttribute('for');
  const field = [...node.querySelectorAll('input'), ...node.querySelectorAll('textarea')].find(
    (f) => f.getAttribute('id') === id,
  );
  if (!field) throw new Error(`no field named ${name}`);
  return field;
}

/** Types `text` into the field labelled `name`, as the owner would. */
async function type(node: FakeNode, name: string, text: string) {
  const field = fieldNamed(node, name);
  field.value = text;
  await act(async () => void field.dispatchEvent(new FakeEvent('input')));
}

/** The params of every call to `method`. */
const paramsOf = (calls: [string, Record<string, unknown>][], method: string) =>
  calls.filter(([m]) => m === method).map(([, p]) => p);

describe('the skill editor', () => {
  it('creates a skill from Add a skill, then shuts and reloads', async () => {
    const engine = fakeEngine({ 'extensions.skill.save': { saved: true, file: '~/x' } });
    const node = await mountPage(engine.request);
    await press(buttonNamed(node, 'Add a skill'));
    await type(node, 'Name', 'pdf-tools');
    await type(node, 'Description', 'Read PDFs');
    await type(node, 'Instructions', 'Use pdftotext.');
    await pressSave(node);
    expect(paramsOf(engine.calls, 'extensions.skill.save')).toEqual([
      { name: 'pdf-tools', description: 'Read PDFs', body: 'Use pdftotext.', create: true },
    ]);
    expect(engine.methods().at(-1)).toBe('extensions.list');
    expect(node.querySelector('form')).toBeNull();
    expect(node.textContent).toContain('Changes apply to your next conversation.');
  });

  it('edits a skill: loads its text, then saves it as an update', async () => {
    const engine = fakeEngine({
      'extensions.get': {
        kind: 'skill',
        name: 'pdf',
        description: 'Read PDFs',
        body: 'Old body',
        file: '~/f',
        editable: true,
      },
    });
    const node = await mountPage(engine.request);
    await press(buttonNamed(skills(node), 'Edit'));
    expect(paramsOf(engine.calls, 'extensions.get')).toEqual([{ kind: 'skill', origin: 'user', name: 'pdf' }]);
    // The name is the folder, so an edit doesn't offer it.
    expect(node.querySelectorAll('label').map((l) => l.textContent)).not.toContain('Name');
    expect((fieldNamed(node, 'Instructions') as unknown as { defaultValue: string }).defaultValue).toBe('Old body');
    await type(node, 'Instructions', 'New body');
    await pressSave(node);
    expect(paramsOf(engine.calls, 'extensions.skill.save')).toEqual([
      { name: 'pdf', description: 'Read PDFs', body: 'New body', create: false },
    ]);
  });

  it('moves a skill to the trash only after asking', async () => {
    const engine = fakeEngine({
      'extensions.get': { kind: 'skill', name: 'pdf', description: 'Read PDFs', body: '', file: '~/f', editable: true },
    });
    const node = await mountPage(engine.request);
    await press(buttonNamed(skills(node), 'Edit'));
    await press(buttonNamed(node, 'Delete'));
    expect(node.textContent).toContain('Move this skill to the trash?');
    expect(paramsOf(engine.calls, 'extensions.skill.delete')).toEqual([]);
    await press(buttonNamed(node, 'Move to trash'));
    expect(paramsOf(engine.calls, 'extensions.skill.delete')).toEqual([{ name: 'pdf' }]);
    expect(node.querySelector('form')).toBeNull();
  });

  it("shows a skill quail can't change read-only, with its text", async () => {
    const list = extensionsList({ skills: [skillRow({ origin: 'claude', editable: false })] });
    const engine = fakeEngine({
      'extensions.list': list,
      'extensions.get': {
        kind: 'skill',
        name: 'pdf',
        description: 'd',
        body: 'The body',
        file: '~/.claude/skills/pdf/SKILL.md',
        editable: false,
      },
    });
    const node = await mountPage(engine.request);
    expect(() => buttonNamed(skills(node), 'Edit')).toThrow();
    await press(buttonNamed(node, 'View'));
    expect(paramsOf(engine.calls, 'extensions.get')).toEqual([{ kind: 'skill', origin: 'claude', name: 'pdf' }]);
    expect(node.querySelector('pre')?.textContent).toBe('The body');
    expect(node.querySelector('form')).toBeNull();
  });

  it('refuses a bad draft before asking the engine, and keeps what was typed', async () => {
    const engine = fakeEngine();
    const node = await mountPage(engine.request);
    await press(buttonNamed(node, 'Add a skill'));
    await type(node, 'Name', 'Bad Name');
    await type(node, 'Description', 'x');
    await pressSave(node);
    expect(node.textContent).toContain('A skill name is 1 to 64 lowercase letters, digits and hyphens');
    expect(paramsOf(engine.calls, 'extensions.skill.save')).toEqual([]);
    expect(node.querySelector('form')).not.toBeNull();
  });

  it("shows the engine's refusal and stays open", async () => {
    const engine = fakeEngine({
      'extensions.skill.save': () => {
        throw new Error('There is already a skill named pdf; pick another name.');
      },
    });
    const node = await mountPage(engine.request);
    await press(buttonNamed(node, 'Add a skill'));
    await type(node, 'Name', 'pdf');
    await type(node, 'Description', 'Read PDFs');
    await pressSave(node);
    expect(node.textContent).toContain('There is already a skill named pdf; pick another name.');
    expect(node.querySelector('form')).not.toBeNull();
  });

  it('saves once when Save is pressed twice', async () => {
    const saves: unknown[] = [];
    const engine = fakeEngine({
      'extensions.skill.save': (p: unknown) => {
        saves.push(p);
        return new Promise(() => {});
      },
    });
    const node = await mountPage(engine.request);
    await press(buttonNamed(node, 'Add a skill'));
    await type(node, 'Name', 'pdf');
    await type(node, 'Description', 'Read PDFs');
    const form = buttonNamed(node, 'Save').closest('form') as FakeNode;
    for (let i = 0; i < 2; i++) await act(async () => void form.dispatchEvent(new FakeEvent('submit')));
    await settle();
    expect(saves).toHaveLength(1);
  });
});

describe('the MCP server form', () => {
  it('adds a program server with exactly the params the engine takes, then offers Restart servers', async () => {
    const engine = fakeEngine({ 'extensions.mcp.save': { saved: true, applies: 'restart' } });
    const node = await mountPage(engine.request);
    await press(buttonNamed(node, 'Add a server'));
    await type(node, 'Name', 'gh');
    await type(node, 'Command', 'npx');
    await type(node, 'Arguments', '-y\n@modelcontextprotocol/server-github');
    await type(node, 'Environment', 'GITHUB_TOKEN=$GITHUB_TOKEN');
    await pressSave(node);
    expect(paramsOf(engine.calls, 'extensions.mcp.save')).toEqual([
      {
        name: 'gh',
        create: true,
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-github'],
        env: { GITHUB_TOKEN: '$GITHUB_TOKEN' },
        enabled: true,
        trust: false,
      },
    ]);
    expect(node.textContent).toContain('Saved to config.toml. Restart servers to start it with these settings.');
    await press(buttonNamed(node, 'Restart servers'));
    expect(engine.methods()).toContain('extensions.restart');
    expect(node.textContent).not.toContain('Saved to config.toml.');
  });

  it('adds a URL server with its headers and trust, and none of the program fields', async () => {
    const engine = fakeEngine();
    const node = await mountPage(engine.request);
    await press(buttonNamed(node, 'Add a server'));
    await type(node, 'Name', 'web');
    await type(node, 'Command', 'left over');
    await press(buttonNamed(node, 'Reaches a URL'));
    expect(() => fieldNamed(node, 'Command')).toThrow();
    await type(node, 'URL', 'https://mcp.example.com/mcp');
    await type(node, 'Headers', 'Authorization=Bearer $TOKEN');
    await flip(fieldNamed(node, 'Run its tools without asking'));
    await pressSave(node);
    expect(paramsOf(engine.calls, 'extensions.mcp.save')).toEqual([
      {
        name: 'web',
        create: true,
        url: 'https://mcp.example.com/mcp',
        headers: { Authorization: 'Bearer $TOKEN' },
        enabled: true,
        trust: true,
      },
    ]);
  });

  it('edits a config.toml server from its definition, and saves it back as an update', async () => {
    const engine = fakeEngine({
      'extensions.get': {
        kind: 'server',
        name: 'github',
        server: { command: 'npx', args: ['-y', 'x'], env: { A: '$A' } },
      },
    });
    const node = await mountPage(engine.request);
    await press(buttonNamed(servers(node), 'Edit'));
    expect(paramsOf(engine.calls, 'extensions.get')).toEqual([{ kind: 'server', name: 'github' }]);
    expect(fieldNamed(node, 'Command').value).toBe('npx');
    await pressSave(node);
    expect(paramsOf(engine.calls, 'extensions.mcp.save')).toEqual([
      {
        name: 'github',
        create: false,
        command: 'npx',
        args: ['-y', 'x'],
        env: { A: '$A' },
        trust: false,
      },
    ]);
  });

  it('removes a server only after asking', async () => {
    const engine = fakeEngine({ 'extensions.get': { kind: 'server', name: 'github', server: { command: 'npx' } } });
    const node = await mountPage(engine.request);
    await press(buttonNamed(servers(node), 'Edit'));
    await press(buttonNamed(node, 'Remove'));
    expect(node.textContent).toContain('Remove this server from config.toml?');
    expect(paramsOf(engine.calls, 'extensions.mcp.remove')).toEqual([]);
    await press(buttonNamed(node, 'Remove'));
    expect(paramsOf(engine.calls, 'extensions.mcp.remove')).toEqual([{ name: 'github' }]);
  });

  it('says what to fix before asking the engine', async () => {
    const engine = fakeEngine();
    const node = await mountPage(engine.request);
    await press(buttonNamed(node, 'Add a server'));
    await type(node, 'Name', 'gh');
    await pressSave(node);
    expect(node.textContent).toContain('Add the command that starts the server.');
    await type(node, 'Command', 'npx');
    await type(node, 'Startup timeout in seconds (optional)', '900');
    await pressSave(node);
    expect(node.textContent).toContain('The startup timeout is a number of seconds above 0, at most 600.');
    expect(paramsOf(engine.calls, 'extensions.mcp.save')).toEqual([]);
  });

  it('warns about a token written out, and how to keep it out of config.toml', async () => {
    const node = await mountPage(fakeEngine().request);
    await press(buttonNamed(node, 'Add a server'));
    await type(node, 'Environment', 'GITHUB_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123456789');
    expect(node.textContent).toContain('GITHUB_TOKEN looks like a secret written out');
    expect(node.textContent).toContain('write $GITHUB_TOKEN here instead');
  });

  it("warns that passing quail's whole environment passes every key and token", async () => {
    const node = await mountPage(fakeEngine().request);
    await press(buttonNamed(node, 'Add a server'));
    expect(node.textContent).toContain("The server gets every key and token in quail's environment");
  });
});

describe('an open server editor leaves on and off to the row', () => {
  const offServer = { kind: 'server', name: 'github', server: { command: 'npx', enabled: false } };

  it("hides the row's switch while its editor is open, and brings it back when it shuts", async () => {
    const engine = fakeEngine({ 'extensions.get': offServer });
    const node = await mountPage(engine.request);
    await press(buttonNamed(servers(node), 'Edit'));
    expect(() => switchNamed(node, 'Use the github server')).toThrow();
    await press(buttonNamed(servers(node), 'Cancel'));
    expect(switchNamed(node, 'Use the github server')).toBeDefined();
  });

  it('has no on/off field, and says nothing of it in an edit, so the server stays as it is by then', async () => {
    const engine = fakeEngine({ 'extensions.get': offServer });
    const node = await mountPage(engine.request);
    await press(buttonNamed(servers(node), 'Edit'));
    expect(node.querySelectorAll('label').map((l) => l.textContent)).not.toContain('Use this server');
    await pressSave(node);
    expect(paramsOf(engine.calls, 'extensions.mcp.save')).toEqual([
      { name: 'github', create: false, command: 'npx', trust: false },
    ]);
  });

  it("opens a server it can't show exactly with the reason, and saves nothing", async () => {
    const engine = fakeEngine({
      'extensions.get': { kind: 'server', name: 'github', server: { command: 'npx', args: ['a\nb'] } },
    });
    const node = await mountPage(engine.request);
    await press(buttonNamed(servers(node), 'Edit'));
    expect(node.textContent).toContain('Edit it in config.toml.');
    await pressSave(node);
    expect(paramsOf(engine.calls, 'extensions.mcp.save')).toEqual([]);
  });

  it('offers Restart servers after a removal, as after a save', async () => {
    const engine = fakeEngine({ 'extensions.get': { kind: 'server', name: 'github', server: { command: 'npx' } } });
    const node = await mountPage(engine.request);
    await press(buttonNamed(servers(node), 'Edit'));
    await press(buttonNamed(node, 'Remove'));
    await press(buttonNamed(node, 'Remove'));
    expect(node.textContent).toContain('Removed from config.toml. Restart servers to stop it.');
    expect(buttonNamed(node, 'Restart servers')).toBeDefined();
  });
});

describe('the inline confirm', () => {
  const skill = { kind: 'skill', name: 'pdf', description: 'Read PDFs', body: '', file: '~/f', editable: true };

  it('puts the focus on Keep it, says the question in a live region, and gives the focus back on Keep it', async () => {
    const node = await mountPage(fakeEngine({ 'extensions.get': skill }).request);
    await press(buttonNamed(skills(node), 'Edit'));
    const del = buttonNamed(node, 'Delete');
    await press(del);
    const keep = buttonNamed(node, 'Keep it');
    expect(win.document.activeElement).toBe(keep);
    const status = node
      .querySelectorAll('[role="status"]')
      .find((n) => n.textContent === 'Move this skill to the trash?');
    expect(status).toBeDefined();
    await press(keep);
    expect(win.document.activeElement?.textContent).toBe('Delete');
  });
});

describe('row buttons name their item', () => {
  it('says which skill or server Edit and View open', async () => {
    const list = extensionsList({ skills: [skillRow(), skillRow({ name: 'tdd', origin: 'claude', editable: false })] });
    const node = await mountPage(fakeEngine({ 'extensions.list': list }).request);
    const names = node.querySelectorAll('button').map((b) => b.getAttribute('aria-label'));
    expect(names).toEqual(
      expect.arrayContaining(['Edit the pdf skill', 'View the tdd skill', 'Edit the github server']),
    );
  });
});
