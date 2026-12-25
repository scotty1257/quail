import { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FieldWithValue } from '../src/engine/protocol/results';
import { FakeEvent, type FakeNode, installFakeWindow } from './fake-dom';

/*
 * What a settings row does once the engine has answered: React's client renderer on a fake document, with an engine
 * that holds each save until the test lets it through. The dropdown and the model picker open popovers the fake
 * document has not got, so stand-ins keep their props and a test picks by calling them as a pick would.
 */

const seen = vi.hoisted(() => ({
  dropdown: undefined as { value: string; onChange: (value: string) => void } | undefined,
  picker: undefined as { current: string; onPick: (id: string) => void } | undefined,
}));

vi.mock('@astryxdesign/core/Selector', () => ({
  Selector: (props: NonNullable<typeof seen.dropdown> & { label: string }) => {
    if (props.label !== 'Section') seen.dropdown = props;
    return null;
  },
}));

vi.mock('../web/src/views/ModelPicker', async (original) => ({
  ...(await original<typeof import('../web/src/views/ModelPicker')>()),
  ModelPicker: (props: NonNullable<typeof seen.picker>) => {
    seen.picker = props;
    return null;
  },
}));

let win = installFakeWindow();
let createRoot: typeof import('react-dom/client').createRoot;
let Settings: typeof import('../web/src/views/Settings');
const mounted: { root: Root; node: FakeNode }[] = [];

beforeAll(async () => {
  ({ createRoot } = await import('react-dom/client'));
  Settings = await import('../web/src/views/Settings');
});

beforeEach(() => {
  win = installFakeWindow();
  vi.stubGlobal('CSS', { supports: () => false, escape: (s: string) => s });
});

afterEach(async () => {
  for (const { root, node } of mounted.splice(0)) {
    await act(async () => root.unmount());
    node.parentNode?.removeChild(node);
  }
  seen.dropdown = undefined;
  seen.picker = undefined;
  vi.unstubAllGlobals();
});

const setting = (over: Partial<FieldWithValue>): FieldWithValue => ({
  key: 'userName',
  section: 'You',
  label: 'Your name',
  help: 'What quail calls you.',
  kind: 'text',
  applies: 'now',
  editable: true,
  value: '',
  ...over,
});

const NOTIFY = setting({ key: 'ui.notify', label: 'Notify', kind: 'bool', value: true });
const STEPS = setting({ key: 'maxSteps', label: 'Max steps', kind: 'number', min: 1, max: 1000, value: 30 });

/** One setting on the page, with the saves it asked for; each waits until the test answers it. */
async function show(field: FieldWithValue) {
  const sent: unknown[] = [];
  type Answer = { error?: string; note?: string };
  const waiting: ((answer: Answer) => void)[] = [];
  const onSet = (_key: string, value: unknown) => {
    sent.push(value);
    return new Promise<Answer>((resolve) => waiting.push(resolve));
  };
  const node = win.document.createElement('div');
  win.document.body.appendChild(node);
  const root = createRoot(node as unknown as Element);
  mounted.push({ root, node });
  const render = (f: FieldWithValue) =>
    act(async () => root.render(createElement(Settings.SettingsView, { fields: [f], onSet })));
  await render(field);
  const row = () => node.querySelector('.field-row') as FakeNode;
  return {
    sent,
    /** The settings are read again, after a lost connection, and the engine holds `value`, which `note` is about. */
    readAgain: (value: FieldWithValue['value'], note?: string) => render({ ...field, value, note }),
    /** The element a screen reader hears the row's line from. */
    status: () => row().querySelector('[role="status"]') as FakeNode,
    input: () => row().querySelector('input') as FakeNode & { checked: boolean },
    /** What the row says, under its name and help. */
    says: () => row().textContent,
    /** The engine answers the oldest save it holds: saved, or refused with a sentence. */
    answer: (error?: string) => act(async () => waiting.shift()?.({ error })),
    /** The engine saves the oldest one, and says what else that changes. */
    answerWithNote: (note: string) => act(async () => waiting.shift()?.({ note })),
  };
}

async function type(input: FakeNode, text: string) {
  input.value = text;
  await act(async () => void input.dispatchEvent(new FakeEvent('input')));
}

const press = (input: FakeNode, key: string, over: Partial<FakeEvent> = {}) =>
  act(async () => void input.dispatchEvent(new FakeEvent('keydown', { key, ...over })));

const pressEnter = (input: FakeNode, over: Partial<FakeEvent> = {}) => press(input, 'Enter', over);

const leave = (input: FakeNode) => act(async () => void input.dispatchEvent(new FakeEvent('focusout')));

async function flip(input: FakeNode & { checked: boolean }) {
  input.checked = !input.checked;
  await act(async () => void input.dispatchEvent(new FakeEvent('click')));
}

describe('a text setting', () => {
  it('saves on Enter, once, though the field is left before the engine has answered', async () => {
    const s = await show(setting({}));
    await type(s.input(), 'Ann');
    await pressEnter(s.input());
    expect(s.sent).toEqual(['Ann']);
    await leave(s.input());
    expect(s.sent).toEqual(['Ann']);
    await s.answer();
    expect(s.says().match(/Saved\./g)).toHaveLength(1);
    await leave(s.input());
    expect(s.sent).toEqual(['Ann']);
  });

  it("does not save on the Enter that ends an input method's composition", async () => {
    const s = await show(setting({}));
    await type(s.input(), 'にほん');
    await pressEnter(s.input(), { isComposing: true });
    // Safari ends the composition before the key, and marks the key with this code instead.
    await pressEnter(s.input(), { keyCode: 229 });
    expect(s.sent).toEqual([]);
  });

  it('is saved and shown without the spaces around it, and keeps the ones inside', async () => {
    const s = await show(setting({}));
    await type(s.input(), '  Ann Lee \t');
    await pressEnter(s.input());
    expect(s.sent).toEqual(['Ann Lee']);
    await s.answer();
    expect(s.input().value).toBe('Ann Lee');
    await type(s.input(), 'Ann Lee ');
    await leave(s.input());
    expect(s.sent).toEqual(['Ann Lee']);
    expect(s.input().value).toBe('Ann Lee');
  });

  it('is left alone when it is only visited, even one config.toml holds with spaces around it', async () => {
    const s = await show(setting({ value: ' Ann ' }));
    await leave(s.input());
    expect(s.sent).toEqual([]);
    expect(s.input().value).toBe(' Ann ');
  });

  it('keeps what was typed when it is refused, with the reason, and Enter sends it again', async () => {
    const s = await show(setting({ value: 'Ann' }));
    await type(s.input(), 'Bob');
    await pressEnter(s.input());
    await s.answer('The connection dropped.');
    expect(s.input().value).toBe('Bob');
    expect(s.says()).toContain('The connection dropped.');
    await pressEnter(s.input());
    expect(s.sent).toEqual(['Bob', 'Bob']);
  });

  it('no longer says "Saved." once it holds something that is not saved', async () => {
    const s = await show(setting({}));
    await type(s.input(), 'Ann');
    await pressEnter(s.input());
    await s.answer();
    expect(s.says()).toContain('Saved.');
    await type(s.input(), 'Anna');
    expect(s.says()).not.toContain('Saved.');
  });

  it('does not say "Saved." of a value typed on before the engine has answered, until that is undone', async () => {
    const s = await show(setting({}));
    await type(s.input(), 'Ann');
    await pressEnter(s.input());
    await type(s.input(), 'Anna');
    await s.answer();
    expect(s.input().value).toBe('Anna');
    expect(s.says()).not.toContain('Saved.');
    await type(s.input(), 'Ann');
    expect(s.says()).toContain('Saved.');
  });
});

describe('a refused change', () => {
  it('puts a switch back to the saved value, with the reason beside it', async () => {
    const s = await show(NOTIFY);
    await flip(s.input());
    expect(s.input().checked).toBe(false);
    await s.answer('config.toml could not be written.');
    expect(s.input().checked).toBe(true);
    expect(s.says()).toContain('config.toml could not be written.');
    // The next press asks for the same change again, and it holds.
    await flip(s.input());
    await s.answer();
    expect(s.sent).toEqual([false, false]);
    expect(s.input().checked).toBe(false);
    expect(s.says()).toContain('Saved.');
  });

  it('goes back to the last value that was saved, not to the one the page opened with', async () => {
    const s = await show(NOTIFY);
    await flip(s.input());
    await s.answer();
    await flip(s.input());
    await s.answer('The connection dropped.');
    expect(s.input().checked).toBe(false);
  });

  it('puts a dropdown back to the saved value', async () => {
    const s = await show(setting({ kind: 'choice', choices: ['off', 'auto'], value: 'auto' }));
    await act(async () => seen.dropdown?.onChange('off'));
    expect(seen.dropdown?.value).toBe('off');
    await s.answer('The connection dropped.');
    expect(seen.dropdown?.value).toBe('auto');
    expect(s.says()).toContain('The connection dropped.');
  });

  it('puts a model setting back to the saved model', async () => {
    const s = await show(setting({ key: 'models.code', label: 'Code model', value: 'local/a' }));
    await act(async () => seen.picker?.onPick('local/b'));
    expect(seen.picker?.current).toBe('local/b');
    await s.answer('The connection dropped.');
    expect(seen.picker?.current).toBe('local/a');
  });

  it('waits for the last of several quick presses: an earlier answer does not move the switch', async () => {
    const s = await show(NOTIFY);
    await flip(s.input());
    await flip(s.input());
    expect(s.sent).toEqual([false, true]);
    await s.answer();
    expect(s.input().checked).toBe(true);
    expect(s.says()).not.toContain('Saved.');
    await s.answer('The connection dropped.');
    expect(s.input().checked).toBe(false);
  });
});

describe('a change on its way', () => {
  it('has no "Saved." beside it from the change before', async () => {
    const s = await show(NOTIFY);
    await flip(s.input());
    await s.answer();
    expect(s.says()).toContain('Saved.');
    await flip(s.input());
    expect(s.says()).not.toContain('Saved.');
    await s.answer();
    expect(s.says()).toContain('Saved.');
  });

  it('has none in a dropdown or a model setting either', async () => {
    const choice = await show(setting({ kind: 'choice', choices: ['off', 'auto', 'always'], value: 'off' }));
    await act(async () => seen.dropdown?.onChange('auto'));
    await choice.answer();
    await act(async () => seen.dropdown?.onChange('always'));
    expect(choice.says()).not.toContain('Saved.');
    const model = await show(setting({ key: 'models.code', label: 'Code model', value: 'local/a' }));
    await act(async () => seen.picker?.onPick('local/b'));
    await model.answer();
    await act(async () => seen.picker?.onPick('local/c'));
    expect(model.says()).not.toContain('Saved.');
  });
});

describe('a save that changes what another setting does', () => {
  const ENGINE = setting({
    key: 'voice.engine',
    label: 'Speech engine',
    kind: 'choice',
    choices: ['caramel', 'say'],
    applies: 'restart',
    value: 'say',
  });
  const NOTE = 'The saved voice name, "Samantha", can\'t be used with caramel: quail will use "caramel-2-female".';

  it('says so under the setting, for as long as it says "Saved."', async () => {
    const s = await show(ENGINE);
    await act(async () => seen.dropdown?.onChange('caramel'));
    await s.answerWithNote(NOTE);
    expect(s.status().textContent).toBe(`Saved. It applies when Quail restarts. ${NOTE}`);
    await act(async () => seen.dropdown?.onChange('say'));
    expect(s.status().textContent).toBe('');
    await s.answer();
    expect(s.status().textContent).toBe('Saved. It applies when Quail restarts.');
  });

  it('says so too when the answer was lost with the connection', async () => {
    const s = await show(ENGINE);
    await act(async () => seen.dropdown?.onChange('caramel'));
    await s.answer('The connection dropped.');
    await s.readAgain('caramel', NOTE);
    expect(s.status().textContent).toBe(`Saved. It applies when Quail restarts. ${NOTE}`);
  });

  it('is not said of a setting that is only read', async () => {
    const s = await show({ ...ENGINE, value: 'caramel', note: NOTE });
    await s.readAgain('caramel', NOTE);
    expect(s.status().textContent).toBe('');
  });
});

describe('a number setting', () => {
  it('goes back to the saved number when it is emptied and left, and saves nothing', async () => {
    const s = await show(STEPS);
    await type(s.input(), '40');
    await pressEnter(s.input());
    await s.answer();
    await type(s.input(), '');
    await pressEnter(s.input());
    expect(s.says()).not.toContain('Saved.');
    await leave(s.input());
    expect(s.input().value).toBe('40');
    expect(s.says()).toContain('Saved.');
    expect(s.sent).toEqual([40]);
  });

  it('no longer says why a number was refused once it is emptied and left', async () => {
    const s = await show(STEPS);
    await type(s.input(), '2.5');
    await pressEnter(s.input());
    await s.answer('Use a whole number from 1 to 1000.');
    expect(s.says()).toContain('Use a whole number');
    await type(s.input(), '');
    await leave(s.input());
    expect(s.input().value).toBe('30');
    expect(s.says()).not.toContain('Use a whole number');
    expect(s.sent).toEqual([2.5]);
  });

  it('saves a number typed or stepped to after it was emptied', async () => {
    const s = await show(STEPS);
    await type(s.input(), '');
    await type(s.input(), '40');
    await leave(s.input());
    expect(s.sent).toEqual([40]);
    await s.answer();
    await type(s.input(), '');
    await press(s.input(), 'ArrowUp');
    const stepped = Number(s.input().value);
    await pressEnter(s.input());
    expect(s.sent).toEqual([40, stepped]);
  });

  it('drops an old "Saved." when what is typed is not a number', async () => {
    const s = await show(STEPS);
    await type(s.input(), '40');
    await pressEnter(s.input());
    await s.answer();
    expect(s.sent).toEqual([40]);
    expect(s.says()).toContain('Saved.');
    await type(s.input(), 'abc');
    await pressEnter(s.input());
    expect(s.says()).toContain('Enter a number.');
    expect(s.says()).not.toContain('Saved.');
  });

  it('does not say "Saved." beside text that is not a number, typed before the engine has answered', async () => {
    const s = await show(STEPS);
    await type(s.input(), '40');
    await pressEnter(s.input());
    await type(s.input(), 'abc');
    await pressEnter(s.input());
    await s.answer();
    expect(s.says()).toContain('Enter a number.');
    expect(s.says()).not.toContain('Saved.');
    // A key ends "Enter a number."; the text is still no saved number, moved through or corrected.
    await press(s.input(), 'ArrowLeft');
    expect(s.says()).not.toContain('Saved.');
    await press(s.input(), 'Backspace');
    await type(s.input(), 'ab');
    expect(s.says()).not.toContain('Saved.');
  });

  it('no longer says "Saved." while another number is typed, and saves nothing for text that is no number', async () => {
    const s = await show(STEPS);
    await type(s.input(), '40');
    await pressEnter(s.input());
    await s.answer();
    await type(s.input(), '4');
    expect(s.says()).not.toContain('Saved.');
    await press(s.input(), 'ArrowUp');
    await type(s.input(), 'abc');
    await pressEnter(s.input());
    await leave(s.input());
    expect(s.sent).toEqual([40]);
    // Back at the saved number, the line holds again.
    await type(s.input(), '40');
    await pressEnter(s.input());
    expect(s.sent).toEqual([40]);
    expect(s.says()).toContain('Saved.');
  });

  it('saves once when Enter is followed by leaving the field before the engine has answered', async () => {
    const s = await show(STEPS);
    await type(s.input(), '40');
    await pressEnter(s.input());
    await leave(s.input());
    expect(s.sent).toEqual([40]);
  });
});

describe('a setting read again after the connection was lost', () => {
  const DROPPED = 'The connection dropped.';

  it('shows a switch as it was saved, and says so, when only the answer was lost', async () => {
    const s = await show(NOTIFY);
    await flip(s.input());
    await s.answer(DROPPED);
    expect(s.input().checked).toBe(true);
    await s.readAgain(false);
    expect(s.input().checked).toBe(false);
    expect(s.status().textContent).toBe('Saved.');
    // The next press asks for the other value, not for the one the engine already has.
    await flip(s.input());
    expect(s.sent).toEqual([false, true]);
  });

  it('still says the connection dropped when the change never reached the engine', async () => {
    const s = await show(NOTIFY);
    await flip(s.input());
    await s.answer(DROPPED);
    await s.readAgain(true);
    expect(s.input().checked).toBe(true);
    expect(s.status().textContent).toBe(DROPPED);
  });

  it('shows what was saved elsewhere, without an old "Saved."', async () => {
    const s = await show(setting({}));
    await type(s.input(), 'Ann');
    await pressEnter(s.input());
    await s.answer();
    await s.readAgain('Bob');
    expect(s.input().value).toBe('Bob');
    expect(s.status().textContent).toBe('');
    await leave(s.input());
    expect(s.sent).toEqual(['Ann']);
  });

  it('keeps text that is being typed, and one whose save was lost', async () => {
    const s = await show(setting({ value: 'Ann' }));
    await type(s.input(), 'Zel');
    await s.readAgain('Bob');
    expect(s.input().value).toBe('Zel');
    await type(s.input(), 'Zelda');
    await pressEnter(s.input());
    await s.answer(DROPPED);
    await s.readAgain('Bob');
    expect(s.input().value).toBe('Zelda');
    expect(s.status().textContent).toBe(DROPPED);
    await s.readAgain('Zelda');
    expect(s.input().value).toBe('Zelda');
    expect(s.status().textContent).toBe('Saved.');
  });

  it('keeps a number that is being typed, and a visited one takes the new value without saving the old', async () => {
    const s = await show(STEPS);
    await act(async () => s.input().focus());
    await type(s.input(), '4');
    await s.readAgain(35);
    expect(s.input().value).toBe('4');
    await type(s.input(), '40');
    await pressEnter(s.input());
    await s.answer();
    await s.readAgain(50);
    await leave(s.input());
    expect(s.input().value).toBe('50');
    await leave(s.input());
    expect(s.sent).toEqual([40]);
  });

  it('puts a number field that is emptied back to the new value, and saves nothing', async () => {
    const s = await show(STEPS);
    await act(async () => s.input().focus());
    await type(s.input(), '3');
    await s.readAgain(50);
    await type(s.input(), '');
    await leave(s.input());
    expect(s.input().value).toBe('50');
    expect(s.sent).toEqual([]);
    expect(s.status().textContent).toBe('');
  });

  it('keeps a space typed just before, until the field is left', async () => {
    const s = await show(setting({ value: 'Porto' }));
    await type(s.input(), 'Porto ');
    await s.readAgain('Porto');
    expect(s.input().value).toBe('Porto ');
    await s.readAgain('Lisbon');
    expect(s.input().value).toBe('Porto ');
    await type(s.input(), 'Porto Alegre');
    await pressEnter(s.input());
    expect(s.sent).toEqual(['Porto Alegre']);
  });

  it('takes the new value once such a space was left behind', async () => {
    const s = await show(setting({ value: 'Porto' }));
    await type(s.input(), 'Porto ');
    await leave(s.input());
    expect(s.input().value).toBe('Porto');
    await s.readAgain('Lisbon');
    expect(s.input().value).toBe('Lisbon');
    await leave(s.input());
    expect(s.sent).toEqual([]);
  });

  it('leaves the keyboard in a number field that takes the new value, saved with Enter or only visited', async () => {
    const s = await show(STEPS);
    const hasFocus = () => win.document.activeElement === s.input();
    await act(async () => s.input().focus());
    await s.readAgain(35);
    expect({ value: s.input().value, hasFocus: hasFocus() }).toEqual({ value: '35', hasFocus: true });
    await type(s.input(), '40');
    await pressEnter(s.input());
    await s.answer();
    await s.readAgain(50);
    expect({ value: s.input().value, hasFocus: hasFocus() }).toEqual({ value: '50', hasFocus: true });
    expect(s.sent).toEqual([40]);
  });

  it('keeps a number field the one to type in when the window comes back to the front', async () => {
    const s = await show(STEPS);
    await act(async () => s.input().focus());
    // Another app is in front: the field hears that it was left, and stays the page's active element.
    await leave(s.input());
    await s.readAgain(35);
    expect({ value: s.input().value, isActive: win.document.activeElement === s.input() }).toEqual({
      value: '35',
      isActive: true,
    });
  });

  it('gives the keyboard to no number field that did not have it', async () => {
    const s = await show(STEPS);
    await act(async () => s.input().focus());
    // The fake document's blur() moves the focus and sends no event.
    s.input().blur();
    await leave(s.input());
    await s.readAgain(35);
    expect(win.document.activeElement === win.document.body).toBe(true);
  });

  it('shows a change that is on its way over an older reading', async () => {
    const s = await show(NOTIFY);
    await flip(s.input());
    await s.readAgain(true);
    expect(s.input().checked).toBe(false);
    await s.answer();
    expect(s.input().checked).toBe(false);
    expect(s.status().textContent).toBe('Saved.');
  });
});

describe('what a screen reader hears', () => {
  it('is an element that was there before the first save, and new text for each save, the same words or not', async () => {
    const s = await show(NOTIFY);
    const line = s.status();
    expect(line.textContent).toBe('');
    await flip(s.input());
    await s.answer();
    const first = line.childNodes[0];
    expect(first.textContent).toBe('Saved.');
    await flip(s.input());
    await s.answer();
    expect(s.status()).toBe(line);
    expect(line.textContent).toBe('Saved.');
    expect(line.childNodes[0]).not.toBe(first);
  });
});
