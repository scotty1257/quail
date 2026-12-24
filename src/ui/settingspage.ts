import { isProjectMode } from '../config';
import type { TomlScalar } from '../config/edit';
import { type ConfigField, cycleField, parseFieldInput } from '../config/fields';
import { BOX, wrappedLines } from './questionbox';
import { listFit } from './viewport';

/** Where the settings page is: the field under the cursor, and the text being typed for a text or number field. */
export interface PageState {
  /** Index into CONFIG_FIELDS. */
  cursor: number;
  /** Set while a text or number field is being edited: the draft text. */
  draft?: string;
  message?: { text: string; tone: 'ok' | 'error' };
}

/** The keys the page reacts to, from Ink's useInput (input string and key flags). */
export interface PageKey {
  input: string;
  up?: boolean;
  down?: boolean;
  left?: boolean;
  right?: boolean;
  enter?: boolean;
  escape?: boolean;
  backspace?: boolean;
  ctrl?: boolean;
  meta?: boolean;
  tab?: boolean;
}

/**
 * What a key does: the next state, a value the component must save, or a request to close the page. pageKey never
 * writes a file itself, so the component owns the save and reports back through savedMessage.
 */
export type PageResult = { state: PageState; save?: { field: ConfigField; value: TomlScalar }; close?: true };

/**
 * The settings page's reaction to one key. In browse mode the keys move the cursor and change the field under it; while
 * a draft is open they edit the draft. `current` reads a field's value as the config holds it now.
 */
export function pageKey(
  state: PageState,
  key: PageKey,
  fields: ConfigField[],
  current: (f: ConfigField) => TomlScalar,
): PageResult {
  return state.draft === undefined ? browseKey(state, key, fields, current) : draftKey(state, key, fields);
}

function browseKey(
  state: PageState,
  key: PageKey,
  fields: ConfigField[],
  current: (f: ConfigField) => TomlScalar,
): PageResult {
  if (key.escape) return { state, close: true };
  const step = cursorStep(key);
  if (step !== undefined) return { state: { cursor: wrap(state.cursor + step, fields.length) } };
  const field = fields[state.cursor];
  if (!field) return { state };
  return changeField(state, key, field, current);
}

/** -1 or 1 for the keys that move the cursor (arrows, ctrl+p, ctrl+n), or undefined for any other key. */
function cursorStep(key: PageKey): -1 | 1 | undefined {
  if (key.up || (key.ctrl && key.input === 'p')) return -1;
  if (key.down || (key.ctrl && key.input === 'n')) return 1;
  return undefined;
}

/** Wrap an index into 0..n-1, so moving past either end comes back round. */
function wrap(index: number, n: number): number {
  return (index + n) % n;
}

/** The key's effect on the field under the cursor: a save for a bool or choice, or a draft to open for text and numbers. */
function changeField(
  state: PageState,
  key: PageKey,
  field: ConfigField,
  current: (f: ConfigField) => TomlScalar,
): PageResult {
  const cursor = state.cursor;
  if (field.kind === 'bool') {
    const toggles = key.enter || key.input === ' ' || key.left || key.right;
    return toggles
      ? { state: { cursor }, save: { field, value: cycleField(field, current(field) as boolean) } }
      : { state };
  }
  if (field.kind === 'choice') {
    if (key.left) return saveChoice(cursor, field, current, -1);
    const forward = key.enter || key.input === ' ' || key.right;
    return forward ? saveChoice(cursor, field, current, 1) : { state };
  }
  return key.enter ? { state: { cursor, draft: String(current(field)) } } : { state };
}

function saveChoice(
  cursor: number,
  field: ConfigField,
  current: (f: ConfigField) => TomlScalar,
  dir: 1 | -1,
): PageResult {
  return { state: { cursor }, save: { field, value: cycleField(field, current(field) as string, dir) } };
}

function draftKey(state: PageState, key: PageKey, fields: ConfigField[]): PageResult {
  const cursor = state.cursor;
  const draft = state.draft ?? '';
  if (key.escape) return { state: { cursor } };
  if (key.enter) return submitDraft(cursor, draft, fields[cursor]);
  if (key.backspace) return { state: { cursor, draft: draft.slice(0, -1) } };
  if (key.ctrl && key.input === 'u') return { state: { cursor, draft: '' } };
  if (isTyping(key)) return { state: { cursor, draft: draft + key.input } };
  return { state };
}

/** The page after a paste, which only adds to the draft of a field being edited: it changes and saves no setting. */
export function pastedOnPage(state: PageState, text: string): PageState {
  if (state.draft === undefined || !text) return state;
  return { cursor: state.cursor, draft: state.draft + text };
}

/** Enter on a draft: the value to save, or the error to show while the draft stays open. */
function submitDraft(cursor: number, draft: string, field: ConfigField | undefined): PageResult {
  if (!field) return { state: { cursor } };
  const parsed = parseFieldInput(field, draft);
  if (parsed.ok) return { state: { cursor }, save: { field, value: parsed.value } };
  return { state: { cursor, draft, message: { text: parsed.error, tone: 'error' } } };
}

/** A key that types a character into the draft: plain text, not a control or navigation key. */
function isTyping(key: PageKey): boolean {
  const navigation = key.up || key.down || key.left || key.right || key.enter || key.escape || key.backspace;
  return !navigation && !key.ctrl && !key.meta && !key.tab && key.input.length > 0;
}

/** The message after a save: what changed, when it takes effect, and `note`, what else it changes (saveField). */
export function savedMessage(field: ConfigField, value: TomlScalar, note?: string): string {
  const timing = field.applies === 'now' ? 'Applies now.' : 'Takes effect next time quail starts.';
  const saved = `${field.label} → ${displayValue(value)}. ${timing}`;
  return note ? `${saved} ${note}` : saved;
}

function displayValue(value: TomlScalar): string {
  if (typeof value === 'boolean') return value ? 'on' : 'off';
  if (value === '') return '(empty)';
  return String(value);
}

/** The keys the page names in its last line. */
export const pageKeys = (editing: boolean) =>
  editing ? 'enter save · ctrl+u clear · esc cancel' : '↑↓ move · enter/space change · ←→ cycle · esc close';

/** The page's blank rows: its padding, and one on either side of the list. */
const BLANK_ROWS = 4;
/** Fewer settings than this at once is hard to find one's way in: the blank rows go first. */
const LIST_LEAST_ROWS = 8;
/** The fewest rows of the list worth showing beside the help. */
const MIN_LIST_ROWS = 3;

/** The words under the list as the screen rows they take, the rows left for the list, and whether blank ones fit. */
export interface PageLayout {
  help: string[];
  message: string[];
  listRows: number;
  spaced: boolean;
}

/**
 * The page fitted into a box `width` columns wide (bar and padding included) and at most `maxRows` rows tall. A
 * fullscreen terminal draws nothing past its last row, so what doesn't fit takes the keys with it, and then the end of
 * the message: at 80×24 the reason a voice is refused takes six rows. So the list gets what the words leave. The blank
 * rows go when that is little, and the help gives way to a message when it is too little even so.
 */
export function pageLayout(
  field: ConfigField | undefined,
  message: string | undefined,
  width: number,
  maxRows: number,
): PageLayout {
  const inner = Math.max(1, width - BOX.edgeColumns);
  const said = message ? wrappedLines(message, inner) : [];
  const help = field
    ? [...wrappedLines(field.help, inner), field.applies === 'now' ? 'applies now' : 'takes effect next start']
    : [];
  // The keys take two rows in a narrow window. The longer line counts, so the list stays as it is when editing starts.
  const keys = Math.max(...[true, false].map((editing) => wrappedLines(pageKeys(editing), inner).length));
  const listBeside = (words: number) =>
    listFit({
      rows: maxRows,
      around: 1 + words + keys,
      blanks: BLANK_ROWS,
      want: Number.POSITIVE_INFINITY,
      least: LIST_LEAST_ROWS,
    });
  const whole = listBeside(said.length + help.length);
  const isRoomForHelp = whole.rows >= MIN_LIST_ROWS || said.length === 0;
  const list = isRoomForHelp ? whole : listBeside(said.length);
  return { help: isRoomForHelp ? help : [], message: said, listRows: list.rows, spaced: list.spaced };
}

/** One row of the settings page: a section heading, or a field with its index in CONFIG_FIELDS. */
export type PageRow = { heading: string } | { field: ConfigField; index: number };

/**
 * The rows to draw, with a heading before each section's first field, and where the cursor's row falls among them.
 * When the rows don't fit `height`, the window is centred on the cursor and moved up to take the cursor's section
 * heading in, so the cursor row is always inside it.
 */
export function pageRows(fields: ConfigField[], cursor: number, height: number): { rows: PageRow[]; cursor: number } {
  const all = allRows(fields);
  const at = all.findIndex((r) => 'field' in r && r.index === cursor);
  if (all.length <= height) return { rows: all, cursor: at };
  const start = windowStart(all, at, height);
  return { rows: all.slice(start, start + height), cursor: at - start };
}

function allRows(fields: ConfigField[]): PageRow[] {
  const rows: PageRow[] = [];
  let section: string | undefined;
  fields.forEach((field, index) => {
    if (field.section !== section) {
      section = field.section;
      rows.push({ heading: section });
    }
    rows.push({ field, index });
  });
  return rows;
}

/** The first row of a window of `height` rows that holds row `at`, with its section heading when it fits. */
function windowStart(rows: PageRow[], at: number, height: number): number {
  const centred = at - Math.floor(height / 2);
  const start = Math.min(Math.max(centred, 0), rows.length - height);
  const heading = sectionHeadingBefore(rows, at);
  return heading < start && at - heading < height ? heading : start;
}

/** The index of the heading that starts the section of row `at`. */
function sectionHeadingBefore(rows: PageRow[], at: number): number {
  let i = at;
  while (i > 0 && !('heading' in rows[i])) i--;
  return i;
}

/**
 * Apply a saved value to the running session, for the settings that the session reads each time it uses them. Other
 * fields need nothing: saveField has already updated the shared config object. Code mode keeps grounding off, as
 * Session does when it starts.
 */
export function applyLive(
  session: { mode: string; grounding: unknown; escalateAfter: number },
  field: ConfigField,
  value: TomlScalar,
): void {
  if (field.key === 'grounding' && !isProjectMode(session.mode)) session.grounding = value;
  if (field.key === 'escalateAfter') session.escalateAfter = value as number;
}
