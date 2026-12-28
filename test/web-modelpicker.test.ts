import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ModelChoice } from '../src/interaction/models';
import { sendLine } from '../web/src/composer';
import {
  COST_OPTIONS,
  changesDefaults,
  chosenModel,
  EMPTY_FILTER,
  EMPTY_TEXT,
  filterHint,
  followOpen,
  forgetModels,
  INCOMPLETE_TEXT,
  isLoaded,
  labMark,
  labOptions,
  leavesText,
  liveLine,
  MENU_HEIGHT,
  menuPlacement,
  menuRoom,
  modelFilter,
  modelLabel,
  modelsToShow,
  modelTip,
  modelToOpen,
  moreRows,
  moveCursor,
  NEVER_OPENED,
  NO_MODELS_TEXT,
  offeredPick,
  PAGE,
  type PickerFilter,
  type PickerRow,
  pickerRows,
  readPickedModel,
  readsList,
  rememberedModels,
  rememberModels,
  showsLocation,
  spokenRow,
  startCursor,
  switchLine,
  toggleLocation,
  withoutLoaded,
  writePickedModel,
} from '../web/src/modelpicker';
import { LabMark } from '../web/src/views/LabMark';
import { EmptyRows, ModelPickerPanel } from '../web/src/views/ModelPicker';
import { StatusBar } from '../web/src/views/StatusBar';

const local = (name: string, lab: string): ModelChoice => ({
  id: `local/${name}`,
  label: `local/${name}`,
  lab,
  location: 'local',
  cost: 'free',
  detail: '21 GB',
});
const remote = (id: string, lab: string, cost: ModelChoice['cost']): ModelChoice => ({
  id: `openrouter/${id}`,
  label: `openrouter/${id}`,
  lab,
  location: 'remote',
  cost,
});

const ORNITH = local('ornith-1.5-35b', 'unknown');
const GEMMA = local('gemma-4-27b', 'google');
const QWEN = remote('qwen/qwen3-coder', 'qwen', { prompt: 0.2, completion: 0.8 });
const SONNET = remote('anthropic/claude-sonnet-4.5', 'anthropic', { prompt: 3, completion: 15 });
const OPUS = remote('anthropic/claude-opus-4.5', 'anthropic', { prompt: 15, completion: 75 });
const FREE = remote('google/gemma-3-27b-it:free', 'google', 'free');
const AUTO = remote('openrouter/auto', 'openrouter', 'unknown');
const MIXED = [ORNITH, GEMMA, QWEN, SONNET, OPUS, FREE, AUTO];
const REMOTE_ONLY = [QWEN, SONNET, OPUS, FREE, AUTO];

const filter = (f: Partial<PickerFilter>): PickerFilter => ({ ...EMPTY_FILTER, ...f });
const ids = (models: ModelChoice[], f: Partial<PickerFilter>) =>
  pickerRows(models, filter(f)).rows.map((r) => r.id.replace(/^(openrouter|local)\//, ''));

describe('the filter box', () => {
  it('counts the models it filters', () => {
    expect([0, 1, 2, 341].map(filterHint)).toEqual([
      '0 models: type to filter',
      '1 model: type to filter',
      '2 models: type to filter',
      '341 models: type to filter',
    ]);
  });
});

describe("the model picker's filters", () => {
  it('offers the cost choices by the input price: any, free, under $1 and under $5 a million tokens', () => {
    expect(COST_OPTIONS.map((o) => o.label)).toEqual(['Any cost', 'Free', 'Input under $1/M', 'Input under $5/M']);
    expect(COST_OPTIONS.map((o) => o.maxCost)).toEqual([undefined, 0, 1, 5]);
  });

  it('shows the Local and Remote chips only when the list has both', () => {
    expect(showsLocation(MIXED)).toBe(true);
    expect(showsLocation(REMOTE_ONLY)).toBe(false);
    expect(showsLocation([ORNITH, GEMMA])).toBe(false);
    expect(showsLocation([])).toBe(false);
  });

  it('presses one location chip at a time, and pressing it again lets every model back in', () => {
    const onLocal = toggleLocation(EMPTY_FILTER, 'local');
    expect(onLocal.location).toBe('local');
    expect(toggleLocation(onLocal, 'remote').location).toBe('remote');
    expect(toggleLocation(onLocal, 'local').location).toBeUndefined();
  });

  it('offers every lab in the list once, after "Any lab", with unknown last', () => {
    expect(labOptions(MIXED)).toEqual([
      { value: '', label: 'Any lab' },
      { value: 'anthropic', label: 'anthropic' },
      { value: 'google', label: 'google' },
      { value: 'openrouter', label: 'openrouter' },
      { value: 'qwen', label: 'qwen' },
      { value: 'unknown', label: 'unknown' },
    ]);
  });

  it('hands filterModels each chip as its filter field', () => {
    expect(modelFilter(MIXED, EMPTY_FILTER)).toEqual({ text: '' });
    expect(modelFilter(MIXED, filter({ text: 'son', location: 'remote', lab: 'anthropic', cost: 'under5' }))).toEqual({
      text: 'son',
      location: 'remote',
      lab: 'anthropic',
      maxCost: 5,
    });
    expect(modelFilter(MIXED, filter({ cost: 'free' }))).toEqual({ text: '', maxCost: 0 });
  });

  it('drops a location or lab the list cannot show a control for, so a hidden filter never empties the list', () => {
    expect(modelFilter(REMOTE_ONLY, filter({ location: 'local', lab: 'meta-llama' }))).toEqual({ text: '' });
  });

  it('narrows by location, lab, cost and text, each through filterModels', () => {
    expect(ids(MIXED, { location: 'local' })).toEqual(['ornith-1.5-35b', 'gemma-4-27b']);
    expect(ids(MIXED, { lab: 'google' })).toEqual(['gemma-4-27b', 'google/gemma-3-27b-it:free']);
    expect(ids(MIXED, { cost: 'free' })).toEqual(['ornith-1.5-35b', 'gemma-4-27b', 'google/gemma-3-27b-it:free']);
    // Under $1 compares the input price; a free model passes and an unpriced one does not.
    expect(ids(MIXED, { cost: 'under1' })).toEqual([
      'ornith-1.5-35b',
      'gemma-4-27b',
      'qwen/qwen3-coder',
      'google/gemma-3-27b-it:free',
    ]);
    expect(ids(MIXED, { cost: 'under5', location: 'remote' })).toEqual([
      'qwen/qwen3-coder',
      'anthropic/claude-sonnet-4.5',
      'google/gemma-3-27b-it:free',
    ]);
    expect(ids(MIXED, { text: 'claude opus' })).toEqual(['anthropic/claude-opus-4.5']);
    expect(ids(MIXED, { text: 'claude', cost: 'free' })).toEqual([]);
  });

  it("gives each row the model's readable name, its id, its facts and details, and marks the one in use", () => {
    const { rows, hidden } = pickerRows(MIXED, EMPTY_FILTER, SONNET.id);
    expect(hidden).toBe(0);
    expect(rows[0]).toEqual({
      id: SONNET.id,
      name: 'Claude Sonnet 4.5',
      hint: 'anthropic · remote · $3.00/$15.00 per M',
      current: true,
      loaded: false,
      lab: 'anthropic',
    });
    expect(rows[1]).toEqual({
      id: ORNITH.id,
      name: 'Ornith 1.5 35B',
      hint: 'local · free · 21 GB',
      current: false,
      loaded: false,
      lab: 'unknown',
    });
    expect(rows.filter((r) => r.current)).toHaveLength(1);
  });

  it('puts the model in use first, the loaded one next, then the rest in the order the list has them', () => {
    const loaded = { ...local('qwen3-coder', 'qwen'), detail: 'loaded · vision' };
    const models = [ORNITH, GEMMA, loaded, QWEN, SONNET];
    const order = (current?: string, f: Partial<PickerFilter> = {}) =>
      pickerRows(models, filter(f), current).rows.map((r) => r.id);
    expect(order(SONNET.id)).toEqual([SONNET.id, loaded.id, ORNITH.id, GEMMA.id, QWEN.id]);
    // The loaded model in use is first once.
    expect(order(loaded.id)).toEqual([loaded.id, ORNITH.id, GEMMA.id, QWEN.id, SONNET.id]);
    // A model in use that the list does not hold leaves the loaded one first.
    expect(order('local/gone')).toEqual([loaded.id, ORNITH.id, GEMMA.id, QWEN.id, SONNET.id]);
    // The order holds while a filter narrows the list.
    expect(order(SONNET.id, { location: 'remote' })).toEqual([SONNET.id, QWEN.id]);
  });

  it('marks the loaded model, and leaves the word out of its details, as a tag says it', () => {
    const loaded = { ...local('ornith-35b-gguf', 'unknown'), detail: 'loaded · vision' };
    const [row] = pickerRows([loaded], EMPTY_FILTER).rows;
    expect(row).toMatchObject({ name: 'Ornith 35B', hint: 'local · free · vision', loaded: true });
    const alone = { ...loaded, detail: 'loaded' };
    expect(pickerRows([alone], EMPTY_FILTER).rows[0]).toMatchObject({ hint: 'local · free', loaded: true });
  });

  it('knows a model is loaded from the word the engine puts in its details', () => {
    expect(isLoaded({ detail: 'loaded · vision' })).toBe(true);
    expect(isLoaded({ detail: 'vision · loaded' })).toBe(true);
    expect(isLoaded({ detail: '21 GB' })).toBe(false);
    expect(isLoaded({ detail: 'unloaded' })).toBe(false);
    expect(isLoaded({})).toBe(false);
  });

  it('marks no model as loaded once the model is unloaded, and keeps the rest of the list', () => {
    const vision = { ...ORNITH, id: 'local/v', detail: 'loaded · vision' };
    const list = {
      models: [vision, { ...ORNITH, detail: 'loaded' }, QWEN],
      defaults: { chat: 'local/v' },
      incomplete: true,
    };
    expect(withoutLoaded(list)).toEqual({
      ...list,
      models: [{ ...vision, detail: 'vision' }, { ...ORNITH, detail: '' }, QWEN],
    });
  });

  it("names a row by its catalogue's name when the list has one, and a filter matches the name or the id", () => {
    const named = { ...QWEN, name: 'Qwen: Qwen3 Coder 480B A35B' };
    const models = [ORNITH, named, SONNET];
    expect(pickerRows(models, EMPTY_FILTER).rows.map((r) => r.name)).toEqual([
      'Ornith 1.5 35B',
      'Qwen3 Coder 480B A35B',
      'Claude Sonnet 4.5',
    ]);
    // Only the name says 480B, and only the id says openrouter/.
    expect(ids(models, { text: '480b' })).toEqual(['qwen/qwen3-coder']);
    expect(ids(models, { text: 'openrouter/qwen' })).toEqual(['qwen/qwen3-coder']);
    expect(ids(models, { text: 'sonnet 4.5' })).toEqual(['anthropic/claude-sonnet-4.5']);
  });

  it('draws a page of a long list and counts the rest, which scrolling draws', () => {
    const many = Array.from({ length: PAGE + 30 }, (_, i) => remote(`lab/model-${i}`, 'lab', 'free'));
    const all = pickerRows(many, EMPTY_FILTER);
    expect(all.rows).toHaveLength(PAGE);
    expect(all.hidden).toBe(30);
    expect(pickerRows(many, filter({ text: 'model-7' })).hidden).toBe(0);
    // Scrolling near the end asks for the next page, which reaches every model.
    const next = pickerRows(many, EMPTY_FILTER, undefined, moreRows(PAGE, many.length));
    expect(next.rows).toHaveLength(PAGE + 30);
    expect(next.rows.at(-1)?.id).toBe(`openrouter/lab/model-${PAGE + 29}`);
    expect(next.hidden).toBe(0);
  });

  it('draws a page more at a time, never past the matches', () => {
    expect(moreRows(PAGE, 1000)).toBe(2 * PAGE);
    expect(moreRows(PAGE, PAGE + 5)).toBe(PAGE + 5);
    expect(moreRows(PAGE, 10)).toBe(10);
  });
});

describe("the model picker's keys", () => {
  it('starts on the current model when it is listed, else on the first row', () => {
    const { rows } = pickerRows(MIXED, EMPTY_FILTER, SONNET.id);
    expect(startCursor(rows)).toBe(0);
    expect(startCursor(rows.map((r, i) => ({ ...r, current: i === 3 })))).toBe(3);
    expect(startCursor(pickerRows(MIXED, EMPTY_FILTER, 'local/gone').rows)).toBe(0);
    expect(startCursor([])).toBe(0);
  });

  it('moves with the arrows and stops at either end', () => {
    expect(moveCursor(0, 'ArrowDown', 3)).toBe(1);
    expect(moveCursor(2, 'ArrowDown', 3)).toBe(2);
    expect(moveCursor(1, 'ArrowUp', 3)).toBe(0);
    expect(moveCursor(0, 'ArrowUp', 3)).toBe(0);
    // A list that shrank under the cursor brings it back inside.
    expect(moveCursor(9, 'ArrowUp', 3)).toBe(1);
    expect(moveCursor(0, 'ArrowDown', 0)).toBe(0);
  });
});

describe('the way from the filter box to Unload', () => {
  const at = (selectionStart: number, selectionEnd = selectionStart) => ({
    value: 'orn',
    selectionStart,
    selectionEnd,
  });

  it('is Right Arrow at the end of the text, or in an empty box', () => {
    expect(leavesText({ key: 'ArrowRight' }, at(3))).toBe(true);
    expect(leavesText({ key: 'ArrowRight' }, { value: '', selectionStart: 0, selectionEnd: 0 })).toBe(true);
  });

  it('leaves the arrow to the text while there is some to move through or to select', () => {
    expect(leavesText({ key: 'ArrowRight' }, at(1))).toBe(false);
    expect(leavesText({ key: 'ArrowRight' }, at(0, 3))).toBe(false);
    for (const modifier of ['shiftKey', 'altKey', 'metaKey', 'ctrlKey'])
      expect(leavesText({ key: 'ArrowRight', [modifier]: true }, at(3))).toBe(false);
    expect(leavesText({ key: 'ArrowLeft' }, at(3))).toBe(false);
  });
});

describe("the picker's openings", () => {
  it('numbers each opening, so its contents start afresh, and keeps the number while it shuts', () => {
    // Nothing is in the picker until it first opens.
    expect(followOpen(NEVER_OPENED, false)).toEqual({ open: false, opening: 0 });
    const first = followOpen(NEVER_OPENED, true);
    expect(first).toEqual({ open: true, opening: 1 });
    // A render that changes nothing keeps the same state, so React does not render again.
    expect(followOpen(first, true)).toBe(first);
    // Shutting keeps the opening: the rows stay in the dialog for the shut's three steps.
    const shut = followOpen(first, false);
    expect(shut).toEqual({ open: false, opening: 1 });
    expect(followOpen(shut, true)).toEqual({ open: true, opening: 2 });
  });
});

describe("home's model", () => {
  // Whatever modes the engine names: a fourth one follows its default like the rest.
  const defaults = { chat: ORNITH.id, code: QWEN.id, ask: ORNITH.id, work: SONNET.id };

  it("is the mode's default until the owner picks one, and follows the mode", () => {
    expect(chosenModel('chat', defaults)).toBe(ORNITH.id);
    expect(chosenModel('code', defaults)).toBe(QWEN.id);
    expect(chosenModel('work', defaults)).toBe(SONNET.id);
  });

  it('stays on a model the owner picked for this start, whatever the mode becomes', () => {
    expect(chosenModel('chat', defaults, OPUS.id)).toBe(OPUS.id);
    expect(chosenModel('code', defaults, OPUS.id)).toBe(OPUS.id);
  });

  it('is unknown while the list has not loaded, or for a mode the engine names no default for', () => {
    expect(chosenModel('chat', undefined)).toBeUndefined();
    expect(chosenModel('plan', defaults)).toBeUndefined();
  });

  it("opens the conversation on a picked model, and names none when it is the mode's default", () => {
    expect(modelToOpen('chat', defaults)).toBeUndefined();
    expect(modelToOpen('chat', defaults, OPUS.id)).toBe(OPUS.id);
    expect(modelToOpen('chat', defaults, ORNITH.id)).toBeUndefined();
    // The same pick is not Code's default, so a start in Code names it.
    expect(modelToOpen('code', defaults, ORNITH.id)).toBe(ORNITH.id);
    // A pick made before the defaults were known is still what the owner asked for.
    expect(modelToOpen('chat', undefined, OPUS.id)).toBe(OPUS.id);
  });

  it("shows the model's short name, read from its id or its catalogue, and a plain word before either is known", () => {
    expect(modelLabel(undefined, 'smoke/Ornith-1.5-35B-A3B')).toBe('Ornith 1.5 35B-A3B');
    expect(modelLabel(MIXED, SONNET.id)).toBe('Claude Sonnet 4.5');
    expect(modelLabel([{ ...SONNET, name: 'Anthropic: Claude Sonnet 4.5 (beta)' }], SONNET.id)).toBe(
      'Claude Sonnet 4.5 (beta)',
    );
    expect(modelLabel(MIXED, 'local/custom')).toBe('Custom');
    expect(modelLabel(undefined, undefined)).toBe('Model');
  });

  it("keeps the model's full id in the button's tooltip, before what pressing it does", () => {
    expect(modelTip('smoke/Ornith-1.5-35B-A3B')).toBe('smoke/Ornith-1.5-35B-A3B · Change the model (/model)');
    expect(modelTip('smoke/Ornith-1.5-35B-A3B', { busy: true })).toBe(
      'smoke/Ornith-1.5-35B-A3B · Wait for quail to finish, or stop the turn, to change the model.',
    );
    expect(modelTip(undefined)).toBe('Change the model (/model)');
  });
});

describe("home's pick", () => {
  const defaults = { chat: ORNITH.id, code: QWEN.id };
  const memory = () => {
    const items = new Map<string, string>();
    return {
      getItem: (k: string) => items.get(k) ?? null,
      setItem: (k: string, v: string) => void items.set(k, v),
      removeItem: (k: string) => void items.delete(k),
    };
  };

  it("sticks, even when it is the mode's default, and whatever the mode becomes", () => {
    const storage = memory();
    writePickedModel(storage, ORNITH.id);
    const picked = readPickedModel(storage);
    expect(picked).toBe(ORNITH.id);
    expect(chosenModel('code', defaults, picked)).toBe(ORNITH.id);
    expect(modelToOpen('code', defaults, picked)).toBe(ORNITH.id);
  });

  it('is remembered across visits until another is picked', () => {
    const storage = memory();
    expect(readPickedModel(storage)).toBeUndefined();
    writePickedModel(storage, OPUS.id);
    expect(readPickedModel(storage)).toBe(OPUS.id);
    writePickedModel(storage, QWEN.id);
    expect(readPickedModel(storage)).toBe(QWEN.id);
  });

  it('survives a storage the browser blocks, for this visit only', () => {
    const blocked = {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('blocked');
      },
      removeItem: () => {},
    };
    expect(readPickedModel(blocked)).toBeUndefined();
    expect(() => writePickedModel(blocked, OPUS.id)).not.toThrow();
    expect(readPickedModel(undefined)).toBeUndefined();
  });

  it('is set aside once the model list no longer offers it, so a start does not fail on a removed model', () => {
    expect(offeredPick(OPUS.id, undefined)).toBe(OPUS.id);
    expect(offeredPick(OPUS.id, MIXED)).toBe(OPUS.id);
    expect(offeredPick('local/gone', MIXED)).toBeUndefined();
    expect(offeredPick(undefined, MIXED)).toBeUndefined();
  });
});

describe('the remembered model list', () => {
  const LIST = { models: MIXED, defaults: { chat: ORNITH.id } };
  const NEWER = { models: REMOTE_ONLY, defaults: { chat: QWEN.id } };
  afterEach(() => forgetModels());

  it('is kept for the life of the page, until it is forgotten', () => {
    expect(rememberedModels()).toBeUndefined();
    rememberModels(LIST);
    expect(rememberedModels()).toBe(LIST);
    forgetModels();
    expect(rememberedModels()).toBeUndefined();
  });

  it('is read when a picker opens, and on home only when nothing is remembered', () => {
    expect(readsList({ open: true, eager: false, cached: LIST })).toBe(true);
    expect(readsList({ open: true, eager: true, cached: undefined })).toBe(true);
    expect(readsList({ open: false, eager: true, cached: undefined })).toBe(true);
    // A second visit to home shows what is remembered and asks the engine nothing.
    expect(readsList({ open: false, eager: true, cached: LIST })).toBe(false);
    // A conversation asks only when its picker opens.
    expect(readsList({ open: false, eager: false, cached: undefined })).toBe(false);
    // Settings asks again after a setting that changes the list, though one is remembered.
    expect(readsList({ open: false, eager: true, cached: LIST, refresh: true })).toBe(true);
  });

  it('shows at once while a fresh read is on its way, then gives way to it', () => {
    expect(modelsToShow(LIST, {})).toEqual({ data: LIST });
    expect(modelsToShow(LIST, { data: NEWER })).toEqual({ data: NEWER });
    expect(modelsToShow(undefined, {})).toEqual({});
  });

  it('stays on screen when a fresh read fails, and the failure shows only when there is nothing else', () => {
    expect(modelsToShow(LIST, { error: 'The engine did not answer.' })).toEqual({ data: LIST });
    expect(modelsToShow(undefined, { error: 'The engine did not answer.' })).toEqual({
      error: 'The engine did not answer.',
    });
  });

  it("is forgotten when a line changes a mode's default model, so home does not show the old one", async () => {
    expect(changesDefaults('/model save')).toBe(true);
    expect(changesDefaults('/model  save ')).toBe(true);
    expect(changesDefaults('/model saved-model')).toBe(false);
    expect(changesDefaults('/model')).toBe(false);
    expect(changesDefaults('save the model')).toBe(false);
    const connection = { request: async () => ({}) };
    rememberModels(LIST);
    await sendLine(connection as never, 's1', '/model openrouter/x');
    expect(rememberedModels()).toBe(LIST);
    await sendLine(connection as never, 's1', '/model save');
    expect(rememberedModels()).toBeUndefined();
  });
});

describe("the picker's line for a screen reader", () => {
  it('says how many models match and which one is highlighted', () => {
    expect(liveLine(3, 0, 'local/a')).toBe('3 models match. local/a is highlighted.');
    expect(liveLine(1, 0, 'local/a')).toBe('1 model matches. local/a is highlighted.');
    // Every match is in reach by scrolling, so the count is all of them, not the rows drawn so far.
    expect(liveLine(50, 253, 'local/a')).toBe('303 models match. local/a is highlighted.');
    expect(liveLine(0, 0, undefined)).toBe(EMPTY_TEXT);
  });

  it('says where Right Arrow goes from a loaded row', () => {
    expect(liveLine(3, 0, 'local/a', 'its Unload button')).toBe(
      '3 models match. local/a is highlighted. Right Arrow goes to its Unload button.',
    );
  });

  it('names the highlighted row with its tags, and with its id when another row shown has the same name', () => {
    const row = (id: string, over: Partial<PickerRow> = {}): PickerRow => ({
      id,
      name: 'Qwen 4 35B-A3B',
      hint: '',
      current: false,
      lab: 'qwen',
      loaded: false,
      ...over,
    });
    const plain = row('local/qwen4-35b-a3b-ud-iq4_xs');
    expect(spokenRow(plain, [plain])).toBe('Qwen 4 35B-A3B');
    const both = row('local/qwen4-35b-a3b-ud-iq4_xs', { loaded: true, current: true });
    expect(spokenRow(both, [both])).toBe('Qwen 4 35B-A3B (loaded, in use)');
    const other = row('local/qwen4-35b-a3b-gsq-rco-iq3_xxs', { name: 'Qwen 4 35B-A3B GSQ' });
    const twin = row('local/Qwen4-35B-A3B', { current: true });
    expect(spokenRow(plain, [plain, other])).toBe('Qwen 4 35B-A3B');
    expect(spokenRow(plain, [plain, other, twin])).toBe('Qwen 4 35B-A3B, local/qwen4-35b-a3b-ud-iq4_xs');
    expect(spokenRow(twin, [plain, other, twin])).toBe('Qwen 4 35B-A3B, local/Qwen4-35B-A3B (in use)');
  });
});

describe("the status line's model button", () => {
  const bar = (busy: boolean, model = 'local/a') =>
    renderToStaticMarkup(
      createElement(StatusBar, {
        status: { mode: 'chat', model, auto: false, planMode: false, busy },
        modelButton: { current: null },
      }),
    );

  it('names the model by its short name, with the full id in its tooltip', () => {
    const html = bar(false, 'smoke/Ornith-1.5-35B-A3B');
    expect(html).toMatch(/<button[^>]*aria-label="Model: Ornith 1\.5 35B-A3B"/);
    expect(html).toContain('smoke/Ornith-1.5-35B-A3B · Change the model (/model)');
    // The name is the button's own: its tooltip, which describes it to a screen reader, does not say it again.
    expect(html).not.toContain('Model: Ornith 1.5 35B-A3B · ');
    // The id is in the tooltip only, not on the button.
    expect(html.match(/smoke\/Ornith/g)).toHaveLength(1);
  });

  it('is off while a turn runs, since /model waits for quail to finish, and says what to do', () => {
    const html = bar(true);
    expect(/<button[^>]*aria-label="Model: A"[^>]*>/.exec(html)?.[0]).toMatch(/ (disabled|aria-disabled="true")/);
    expect(html).toContain('local/a · Wait for quail to finish, or stop the turn, to change the model.');
    expect(html).not.toContain('Change the model (/model)');
  });

  it('is on when quail is idle', () => {
    const html = bar(false);
    expect(/<button[^>]*aria-label="Model: A"[^>]*>/.exec(html)?.[0]).not.toMatch(/ (disabled|aria-disabled="true")/);
    expect(html).toContain('local/a · Change the model (/model)');
  });

  it('is a small icon in the status line, as thinking is, not a chip', () => {
    expect(bar(false)).toMatch(/<button[^>]*class="[^"]*\bstatus-icon\b[^"]*"[^>]*aria-label="Model: A"/);
    expect(bar(false)).not.toContain('composer-pick');
  });
});

describe("a lab's mark on a model's row", () => {
  it('draws a lab the table knows, and nothing for an unknown lab or one with no mark', () => {
    expect(labMark('qwen')?.paths.length).toBeGreaterThan(0);
    expect(labMark('qwen')?.viewBox).toBe('0 0 24 24');
    expect(labMark('unknown')).toBeUndefined();
    expect(labMark('some-new-vendor')).toBeUndefined();
    // A lab named like an object's own property is still a lab with no mark, not the property.
    expect(labMark('constructor')).toBeUndefined();
    expect(labMark('toString')).toBeUndefined();
  });

  it('draws the labs of the local models quail runs and the newer OpenRouter vendors', () => {
    for (const lab of ['liquid', 'recursive', 'thinkingmachines', 'nanbeige']) {
      expect(labMark(lab)?.paths.length, lab).toBeGreaterThan(0);
    }
    // OpenRouter's vendor prefixes for these labs, as its catalogue spells them in December 2026.
    for (const lab of ['amazon', 'minimax', 'particle-ai', 'perplexity', 'stepfun', 'typesafe', 'xiaomi']) {
      expect(labMark(lab)?.paths.length, lab).toBeGreaterThan(0);
    }
    // Every other lab in OpenRouter's catalogue in December 2026 but Gryphe, which has no mark of its own.
    const rest = [
      'aion-labs',
      'baidu',
      'cognitivecomputations',
      'elorian',
      'fireworks',
      'inclusionai',
      'inference-net',
      'juice',
      'kt',
      'morph',
      'motif-technologies',
      'nex-agi',
      'openrouter',
      'perceptron',
      'prime-intellect',
      'prism-ml',
      'radixark',
      'reflection',
      'rekaai',
      'relace',
      'sakana',
      'scaledown',
      'tencent',
      'unbiased',
      'upstage',
    ];
    for (const lab of rest) {
      const mark = labMark(lab);
      expect((mark?.paths.length ?? 0) > 0 || mark?.image !== undefined, lab).toBe(true);
    }
    expect(labMark('gryphe')).toBeUndefined();
    // Ornith's mark is its mascot, a picture rather than paths.
    expect(labMark('ornith')?.image).toMatch(/^data:image\/png;base64,/);
  });

  it("gives each drawing of a masked mark its own mask, so every row's mark is cut, not only the first", () => {
    const two = renderToStaticMarkup(
      createElement(
        'div',
        null,
        createElement(LabMark, { lab: 'nex-agi' }),
        createElement(LabMark, { lab: 'nex-agi' }),
      ),
    );
    const ids = [...two.matchAll(/<mask id="([^"]+)"/g)].map((m) => m[1]);
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);
    for (const id of ids) {
      expect(id).toMatch(/^[A-Za-z][\w-]*$/);
      expect(two).toContain(`mask="url(#${id})"`);
    }
    // The cut is the right shape, widened into a gap, taken out of the left one.
    expect(two).toMatch(/<mask [^>]*><rect [^>]*fill="#fff"><\/rect><path [^>]*fill="#000"[^>]*stroke-width="56"/);
  });
});

describe('where the model menu opens and how tall it may be', () => {
  it('opens below its button when it fits there, else above when it fits there, else on the roomier side', () => {
    // The composer sits at the window's bottom: no room below, plenty above.
    expect(menuPlacement({ top: 900, bottom: 930 }, 1000, 420)).toBe('above');
    // A button near the top (Settings): room below.
    expect(menuPlacement({ top: 40, bottom: 70 }, 1000, 420)).toBe('below');
    // A short window: it fits on neither side, and above has more room.
    expect(menuPlacement({ top: 300, bottom: 330 }, 600, 420)).toBe('above');
    expect(menuPlacement({ top: 200, bottom: 230 }, 600, 420)).toBe('below');
  });

  it('is never taller than the room on its side, less a margin, nor than it wants', () => {
    expect(menuRoom({ top: 900, bottom: 930 }, 1000, 'above', MENU_HEIGHT)).toBe(MENU_HEIGHT);
    expect(menuRoom({ top: 300, bottom: 330 }, 600, 'above', MENU_HEIGHT)).toBe(300 - 16);
    expect(menuRoom({ top: 200, bottom: 230 }, 600, 'below', MENU_HEIGHT)).toBe(600 - 230 - 16);
    // A window too short for anything still leaves the menu a height to draw in.
    expect(menuRoom({ top: 10, bottom: 40 }, 50, 'below', MENU_HEIGHT)).toBeGreaterThan(0);
  });
});

describe('switching the model in a conversation', () => {
  it('runs /model with the id, as picking a row in the terminal does', () => {
    expect(switchLine(SONNET.id)).toBe('/model openrouter/anthropic/claude-sonnet-4.5');
  });
});

describe('the model picker', () => {
  const panel = (props: Partial<Parameters<typeof ModelPickerPanel>[0]>) =>
    renderToStaticMarkup(
      createElement(ModelPickerPanel, {
        loaded: { data: { models: MIXED, defaults: {} }, reload: () => {} },
        onPick: () => {},
        ...props,
      }),
    );

  it('has a text filter, the Local and Remote chips, a Lab and a cost selector, and a row for each model', () => {
    const html = panel({ current: SONNET.id });
    expect(html).toContain('type="search"');
    expect(html).toMatch(/aria-pressed="false"[^>]*>.*Local/);
    expect(html).toContain('Remote');
    // The two location chips are toggle chips, filled by the chip class.
    expect(html.match(/<button[^>]*class="[^"]*\bchip\b[^"]*"[^>]*aria-pressed=/g)).toHaveLength(2);
    expect(html).toContain('Any lab');
    expect(html).toContain('Any cost');
    // Each row is named, with its whole id and its facts under the name in muted type.
    for (const m of MIXED) expect(html).toContain(m.id);
    expect(html).toMatch(/>Claude Sonnet 4\.5<(?:(?!<\/li>).)*class="[^"]*\bmodel-row-id\b[^"]*"[^>]*>/);
    expect(html).toContain('openrouter/anthropic/claude-sonnet-4.5 · anthropic · remote · $3.00/$15.00 per M');
    // The model in use is marked by a tag after its name.
    expect(html.match(/>In use</g)).toHaveLength(1);
    expect(html).toMatch(
      /Claude Sonnet 4\.5<\/span><span class="astryx-badge[^"]*\bmodel-tag\b[^>]*>(?:<[^>]+>)*In use</,
    );
    expect(html).not.toContain(INCOMPLETE_TEXT);
    expect(html).not.toContain(EMPTY_TEXT);
  });

  it('tags the loaded model "Loaded" after its name, before the in-use tag, and says loaded nowhere else', () => {
    const loaded = { ...local('ornith-35b-gguf', 'unknown'), detail: 'loaded · vision' };
    const html = panel({
      loaded: { data: { models: [ORNITH, loaded], defaults: {} }, reload: () => {} },
      current: loaded.id,
    });
    expect(html.match(/>Loaded</g)).toHaveLength(1);
    expect(html).toMatch(
      /Ornith 35B<\/span><span class="astryx-badge[^"]*\bmodel-tag\b[^>]*>(?:<[^>]+>)*Loaded(?:<\/[^>]+>)*<span class="astryx-badge[^"]*\bmodel-tag\b[^>]*>(?:<[^>]+>)*In use</,
    );
    expect(html).not.toMatch(/·\s*loaded|loaded\s*·/);
  });

  it("puts each lab's mark before the model's name, and a plain circle for a lab with no mark", () => {
    const html = panel({ current: SONNET.id });
    const rows = html.match(/<li\b.*?<\/li>/g) ?? [];
    expect(rows).toHaveLength(MIXED.length);
    for (const row of rows) {
      const mark = row.search(/class="lab-mark(?:-none)?"/);
      expect(mark, row).toBeGreaterThanOrEqual(0);
      expect(mark).toBeLessThan(row.indexOf('model-row-name'));
    }
    // Claude's row draws the anthropic mark, 20px, in its own colour; Ornith's lab is unknown, so it gets the circle.
    const claude = rows.find((r) => r.includes('>Claude Sonnet 4.5<')) ?? '';
    expect(claude).toMatch(/<svg class="lab-mark"[^>]*width="20" height="20"[^>]*aria-hidden="true"/);
    expect(claude).toMatch(/<path [^>]*fill="#[0-9A-Fa-f]{3,6}"|fill="currentColor"/);
    const ornith = rows.find((r) => r.includes('>Ornith 1.5 35B<')) ?? '';
    expect(ornith).toContain('class="lab-mark-none"');
    expect(ornith).not.toContain('<svg class="lab-mark"');
  });

  it('leaves the location chips out when every model runs in one place', () => {
    const html = panel({ loaded: { data: { models: REMOTE_ONLY, defaults: {} }, reload: () => {} } });
    expect(html).not.toContain('aria-pressed');
    expect(html).toContain('Any lab');
  });

  it("says so, quietly, when a provider's list could not be read", () => {
    const html = panel({ loaded: { data: { models: MIXED, defaults: {}, incomplete: true }, reload: () => {} } });
    expect(INCOMPLETE_TEXT).toBe("Some models may be missing: a provider's list could not be read.");
    expect(html).toContain('Some models may be missing: a provider&#x27;s list could not be read.');
  });

  it('says what to change when nothing matches', () => {
    const html = renderToStaticMarkup(createElement(EmptyRows, { onClear: () => {} }));
    expect(EMPTY_TEXT).toBe('No models match. Clear a filter.');
    expect(html).toContain(EMPTY_TEXT);
    expect(html).toContain('Clear filters');
  });

  it('says there are no models, and how to get one, when the list is empty: no filter is to blame', () => {
    const html = panel({ loaded: { data: { models: [], defaults: {} }, reload: () => {} } });
    expect(html).not.toContain(EMPTY_TEXT);
    expect(html).not.toContain('Clear filters');
    // Once in place of the rows, and once in the line a screen reader hears.
    expect(html.split(NO_MODELS_TEXT)).toHaveLength(3);
    expect(NO_MODELS_TEXT).toMatch(/^No models to show\..*\/model.*OPENROUTER_API_KEY/);
  });

  it('marks the highlighted row for a screen reader, and reads out the count and the highlight politely', () => {
    const html = panel({ current: SONNET.id });
    expect(html.match(/aria-current="true"/g)).toHaveLength(1);
    expect(html).toMatch(/aria-current="true"(?:(?!<\/li>).)*Claude Sonnet 4\.5/);
    expect(html).toMatch(
      /<p class="sr-only" aria-live="polite">7 models match\. Claude Sonnet 4\.5 \(in use\) is highlighted\.<\/p>/,
    );
  });

  it('puts the cursor in the filter box with a mouse, but not on a touch screen, where the keyboard would cover the list', () => {
    expect(panel({})).toMatch(/<input[^>]*autofocus/i);
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === '(pointer: coarse)' }));
    try {
      expect(panel({})).not.toMatch(/<input[^>]*autofocus/i);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('says it is loading, and offers a retry when the list could not be read', () => {
    expect(panel({ loaded: { reload: () => {} } })).toContain('Loading models…');
    const failed = panel({ loaded: { error: 'The engine did not answer.', reload: () => {} } });
    expect(failed).toContain('Couldn&#x27;t load models: The engine did not answer.');
    expect(failed).toContain('Retry');
  });
});
