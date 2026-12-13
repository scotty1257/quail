import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { ModelChoice } from '../src/interaction/models';
import {
  COST_OPTIONS,
  chosenModel,
  EMPTY_FILTER,
  EMPTY_TEXT,
  INCOMPLETE_TEXT,
  labOptions,
  modelFilter,
  modelLabel,
  modelToOpen,
  moveCursor,
  type PickerFilter,
  pickerRows,
  SHOWN,
  showsLocation,
  startCursor,
  switchLine,
  toggleLocation,
} from '../web/src/modelpicker';
import { ModelPickerPanel } from '../web/src/views/ModelPicker';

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

  it("gives each row the model's label, its facts and details, and marks the current one", () => {
    const { rows, hidden } = pickerRows(MIXED, EMPTY_FILTER, SONNET.id);
    expect(hidden).toBe(0);
    expect(rows[0]).toEqual({ id: ORNITH.id, label: ORNITH.label, hint: 'local · free · 21 GB', current: false });
    expect(rows[3]).toEqual({
      id: SONNET.id,
      label: SONNET.label,
      hint: 'anthropic · remote · $3.00/$15.00 per M',
      current: true,
    });
    expect(rows.filter((r) => r.current)).toHaveLength(1);
  });

  it('shows the first rows of a long list and counts the rest, which typing narrows', () => {
    const many = Array.from({ length: SHOWN + 30 }, (_, i) => remote(`lab/model-${i}`, 'lab', 'free'));
    const all = pickerRows(many, EMPTY_FILTER);
    expect(all.rows).toHaveLength(SHOWN);
    expect(all.hidden).toBe(30);
    expect(pickerRows(many, filter({ text: 'model-7' })).hidden).toBe(0);
  });
});

describe("the model picker's keys", () => {
  it('starts on the current model when it is listed, else on the first row', () => {
    const { rows } = pickerRows(MIXED, EMPTY_FILTER, SONNET.id);
    expect(startCursor(rows)).toBe(3);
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

  it("shows the model's label, its id when the list does not hold it, and a plain word before either is known", () => {
    expect(modelLabel(MIXED, SONNET.id)).toBe(SONNET.label);
    expect(modelLabel([{ ...SONNET, label: 'Claude Sonnet 4.5' }], SONNET.id)).toBe('Claude Sonnet 4.5');
    expect(modelLabel(MIXED, 'local/custom')).toBe('local/custom');
    expect(modelLabel(undefined, undefined)).toBe('Model');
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
    expect(html).toContain('Any lab');
    expect(html).toContain('Any cost');
    for (const m of MIXED) expect(html).toContain(m.label);
    expect(html).toContain('anthropic · remote · $3.00/$15.00 per M');
    expect(html.match(/>current</g)).toHaveLength(1);
    expect(html).not.toContain(INCOMPLETE_TEXT);
    expect(html).not.toContain(EMPTY_TEXT);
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
    const html = panel({ initial: filter({ text: 'claude', cost: 'free' }) });
    expect(EMPTY_TEXT).toBe('No models match. Clear a filter.');
    expect(html).toContain(EMPTY_TEXT);
    expect(html).toContain('Clear filters');
  });

  it('says it is loading, and offers a retry when the list could not be read', () => {
    expect(panel({ loaded: { reload: () => {} } })).toContain('Loading models…');
    const failed = panel({ loaded: { error: 'The engine did not answer.', reload: () => {} } });
    expect(failed).toContain('Couldn&#x27;t load models: The engine did not answer.');
    expect(failed).toContain('Retry');
  });
});
