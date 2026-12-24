import { describe, expect, it } from 'vitest';
import { DEFAULTS } from '../src/config';
import { CONFIG_FIELDS, type ConfigField, fieldValue } from '../src/config/fields';
import {
  applyLive,
  type PageState,
  pageKey,
  pageLayout,
  pageRows,
  pastedOnPage,
  savedMessage,
} from '../src/ui/settingspage';

const current = (f: ConfigField) => fieldValue(structuredClone(DEFAULTS), f);
const indexOf = (key: string) => CONFIG_FIELDS.findIndex((f) => f.key === key);
const fieldAt = (key: string) => CONFIG_FIELDS[indexOf(key)];

describe('the settings page keys', () => {
  it('wraps the cursor down from the last field to the first and up from the first to the last', () => {
    const last = CONFIG_FIELDS.length - 1;
    expect(pageKey({ cursor: last }, { input: '', down: true }, CONFIG_FIELDS, current).state.cursor).toBe(0);
    expect(pageKey({ cursor: 0 }, { input: '', up: true }, CONFIG_FIELDS, current).state.cursor).toBe(last);
  });

  it('moves the cursor with ctrl+n and ctrl+p too, and clears a message when it moves', () => {
    const state: PageState = { cursor: 2, message: { text: 'old', tone: 'ok' } };
    const next = pageKey(state, { input: 'n', ctrl: true }, CONFIG_FIELDS, current).state;
    expect(next).toEqual({ cursor: 3 });
    expect(pageKey(next, { input: 'p', ctrl: true }, CONFIG_FIELDS, current).state.cursor).toBe(2);
  });

  it('flips a bool field on enter, space, left or right', () => {
    const cursor = indexOf('ui.mouse');
    const value = !current(fieldAt('ui.mouse'));
    const keys = [{ input: '', enter: true }, { input: ' ' }, { input: '', left: true }, { input: '', right: true }];
    for (const key of keys) {
      expect(pageKey({ cursor }, key, CONFIG_FIELDS, current).save).toEqual({ field: fieldAt('ui.mouse'), value });
    }
  });

  it('steps a choice field left and right, and enter or space moves it forward', () => {
    const cursor = indexOf('grounding');
    const now = () => 'auto';
    const field = fieldAt('grounding');
    expect(pageKey({ cursor }, { input: '', left: true }, CONFIG_FIELDS, now).save).toEqual({ field, value: 'off' });
    expect(pageKey({ cursor }, { input: '', right: true }, CONFIG_FIELDS, now).save).toEqual({
      field,
      value: 'always',
    });
    expect(pageKey({ cursor }, { input: '', enter: true }, CONFIG_FIELDS, now).save).toEqual({
      field,
      value: 'always',
    });
  });

  it('starts editing a number field on enter with its current value as the draft', () => {
    const result = pageKey({ cursor: indexOf('maxSteps') }, { input: '', enter: true }, CONFIG_FIELDS, current);
    expect(result.state.draft).toBe('30');
    expect(result.save).toBeUndefined();
  });

  it('edits the draft by typing and backspace, then saves the parsed number on enter', () => {
    const cursor = indexOf('maxSteps');
    let state: PageState = { cursor, draft: '30' };
    state = pageKey(state, { input: '5' }, CONFIG_FIELDS, current).state;
    expect(state.draft).toBe('305');
    state = pageKey(state, { input: '', backspace: true }, CONFIG_FIELDS, current).state;
    expect(state.draft).toBe('30');
    state = pageKey(state, { input: '0' }, CONFIG_FIELDS, current).state;
    expect(state.draft).toBe('300');
    const done = pageKey(state, { input: '', enter: true }, CONFIG_FIELDS, current);
    expect(done.save).toEqual({ field: fieldAt('maxSteps'), value: 300 });
    expect(done.state.draft).toBeUndefined();
  });

  it('empties the draft on ctrl+u, so a new model name is not added to the old one', () => {
    const cursor = indexOf('models.chat');
    let state: PageState = { cursor, draft: 'local/old', message: { text: 'no', tone: 'error' } };
    state = pageKey(state, { input: 'u', ctrl: true }, CONFIG_FIELDS, current).state;
    expect(state).toEqual({ cursor, draft: '' });
    state = pageKey(state, { input: 'local/new' }, CONFIG_FIELDS, current).state;
    expect(pageKey(state, { input: '', enter: true }, CONFIG_FIELDS, current).save?.value).toBe('local/new');
  });

  it('adds a paste to the draft, and does nothing with one while no field is edited', () => {
    expect(pastedOnPage({ cursor: 2, draft: 'local/', message: { text: 'no', tone: 'error' } }, 'one')).toEqual({
      cursor: 2,
      draft: 'local/one',
    });
    const browsing = { cursor: 2 };
    expect(pastedOnPage(browsing, 'one')).toBe(browsing);
  });

  it('keeps editing with an error message when the draft does not fit the field', () => {
    const cursor = indexOf('maxSteps');
    const result = pageKey({ cursor, draft: 'abc' }, { input: '', enter: true }, CONFIG_FIELDS, current);
    expect(result.save).toBeUndefined();
    expect(result.close).toBeUndefined();
    expect(result.state.draft).toBe('abc');
    expect(result.state.message?.tone).toBe('error');
    expect(result.state.message?.text).toMatch(/whole number/);
  });

  it('cancels an edit on escape without saving or closing the page', () => {
    const cursor = indexOf('maxSteps');
    const result = pageKey({ cursor, draft: '45' }, { input: '', escape: true }, CONFIG_FIELDS, current);
    expect(result.state.draft).toBeUndefined();
    expect(result.save).toBeUndefined();
    expect(result.close).toBeUndefined();
  });

  it('closes the page on escape when nothing is being edited', () => {
    expect(pageKey({ cursor: 0 }, { input: '', escape: true }, CONFIG_FIELDS, current).close).toBe(true);
  });

  it('ignores up and down while editing', () => {
    const result = pageKey({ cursor: 4, draft: '12' }, { input: '', down: true }, CONFIG_FIELDS, current);
    expect(result.state.cursor).toBe(4);
    expect(result.state.draft).toBe('12');
  });
});

describe('the message after a save', () => {
  it('says what changed and that a now setting applies now', () => {
    expect(savedMessage(fieldAt('maxSteps'), 60)).toBe('Max steps per turn → 60. Applies now.');
  });

  it('says a restart setting takes effect next time quail starts, with booleans as on or off', () => {
    expect(savedMessage(fieldAt('ui.fullscreen'), false)).toBe(
      'Fullscreen → off. Takes effect next time quail starts.',
    );
    expect(savedMessage(fieldAt('ui.mouse'), true)).toBe(
      'Mouse wheel scrolling → on. Takes effect next time quail starts.',
    );
  });

  it('ends with what else the save changes', () => {
    expect(savedMessage(fieldAt('voice.engine'), 'say', 'The system voice speaks.')).toBe(
      'Speech engine → say. Takes effect next time quail starts. The system voice speaks.',
    );
  });

  it('shows empty text as (empty)', () => {
    expect(savedMessage(fieldAt('voice.name'), '')).toBe('Voice name → (empty). Takes effect next time quail starts.');
  });
});

describe('the rows of the settings page', () => {
  it('puts a section heading before the first field of each section', () => {
    const { rows } = pageRows(CONFIG_FIELDS, 0, 1000);
    const headings = rows.flatMap((r, i) => ('heading' in r ? [{ heading: r.heading, at: i }] : []));
    expect(headings.map((h) => h.heading)).toEqual([...new Set(CONFIG_FIELDS.map((f) => f.section))]);
    for (const { heading, at } of headings) {
      const after = rows[at + 1];
      expect(after && 'field' in after && after.field.section).toBe(heading);
    }
  });

  it('keeps the cursor row inside a window of 8 rows as the cursor moves', () => {
    for (const cursor of [0, 3, 15, 30, CONFIG_FIELDS.length - 1]) {
      const { rows, cursor: at } = pageRows(CONFIG_FIELDS, cursor, 8);
      expect(rows).toHaveLength(8);
      const row = rows[at];
      expect(row && 'field' in row && row.index).toBe(cursor);
    }
  });

  it('shows every row when they all fit', () => {
    const { rows } = pageRows(CONFIG_FIELDS, 2, 1000);
    expect(rows.filter((r) => 'field' in r)).toHaveLength(CONFIG_FIELDS.length);
  });
});

describe('the page fitted to a screen', () => {
  const FIXED = 6;
  const long = 'Some words about why this cannot be saved. '.repeat(9);

  it('gives the list the rows that the help and the message leave', () => {
    const { help, message, listRows } = pageLayout(fieldAt('voice.name'), undefined, 77, 40);
    expect(help.join(' ')).toBe(`${fieldAt('voice.name').help} takes effect next start`);
    expect(message).toEqual([]);
    expect(FIXED + help.length + listRows).toBe(40);
  });

  it('shows a long message whole, and leaves out the blank rows and then the help when the list gets too little', () => {
    const TITLE_AND_KEYS = 2;
    const roomy = pageLayout(fieldAt('voice.name'), long, 77, 40);
    expect(roomy.spaced).toBe(true);
    expect(FIXED + roomy.message.length + roomy.help.length + roomy.listRows).toBe(40);
    const short = pageLayout(fieldAt('voice.name'), long, 77, 16);
    expect(short.spaced).toBe(false);
    expect(short.help).toEqual(roomy.help);
    expect(TITLE_AND_KEYS + short.message.length + short.help.length + short.listRows).toBe(16);
    const shorter = pageLayout(fieldAt('voice.name'), long, 77, 12);
    expect(shorter.message.join(' ')).toBe(long.trim());
    expect(shorter.help).toEqual([]);
    expect(TITLE_AND_KEYS + shorter.message.length + shorter.listRows).toBe(12);
  });

  it('counts the two rows the keys take in a narrow window, also while a value is typed', () => {
    const { help, listRows } = pageLayout(fieldAt('voice.name'), undefined, 40, 30);
    expect(1 + 2 + 4 + help.length + listRows).toBe(30);
  });

  it('keeps one row of the list on a screen that is too small for the rest', () => {
    expect(pageLayout(fieldAt('voice.name'), long, 40, 12).listRows).toBe(1);
  });
});

describe('applying a saved value to a running session', () => {
  it('sets grounding, in code mode too: the conversation may go back to chat', () => {
    const chat = { mode: 'chat', grounding: 'off', escalateAfter: 3 };
    applyLive(chat, fieldAt('grounding'), 'always');
    expect(chat.grounding).toBe('always');

    const code = { mode: 'code', grounding: 'off', escalateAfter: 3 };
    applyLive(code, fieldAt('grounding'), 'always');
    expect(code.grounding).toBe('always');
  });

  it('sets escalateAfter', () => {
    const s = { mode: 'code', grounding: 'off', escalateAfter: 3 };
    applyLive(s, fieldAt('escalateAfter'), 5);
    expect(s.escalateAfter).toBe(5);
  });
});
