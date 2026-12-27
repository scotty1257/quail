import { parseTuneInput, type TuneKey, type TuneRow, type TuneView } from '../models/tune';
import { displayText } from '../util/text';
import { displayWidth, truncateEnd, truncateStart } from './graphemes';
import { BOX, wrappedLines } from './questionbox';
import { cursorStep, editedDraft, type PageKey, pageRows, wrap } from './settingspage';
import { listFit } from './viewport';

/** The /tune panel's keys and lines, free of Ink so tests can press keys and read lines. tunepanel.tsx draws them. */

export interface TuneMessage {
  text: string;
  tone: 'ok' | 'error' | 'info';
}

export interface TuneState {
  view: TuneView;
  /** Index into the view's rows. */
  cursor: number;
  /** Set while the row's value is being typed. */
  draft?: string;
  message?: TuneMessage;
  /** The model's server is being given the saved values. */
  reloading?: boolean;
}

/** A value to save, or to take back. `makers`: m was pressed on a row whose usual values already are the maker's. */
export type TuneChange =
  | { kind: 'set'; key: TuneKey; value: number }
  | { kind: 'reset'; key: TuneKey; makers?: { text: string } };

/** What the panel has to do for a key. */
export type TuneEffect = TuneChange | { kind: 'reload' } | { kind: 'close' };

/** The state after a key. With a change it is the state once that is saved: one that fails leaves the panel as it was. */
export interface TuneResult {
  state: TuneState;
  effect?: TuneEffect;
}

export const openTune = (view: TuneView): TuneState => ({ view, cursor: 0 });

/** The panel with a message, and with the draft if one is open. */
const say = (state: TuneState, text: string, tone: TuneMessage['tone']): TuneState => ({
  ...state,
  message: { text, tone },
});

/** What a key does. While the model is reloading only esc does anything, so that no key asks for a second reload. */
export function tuneKey(state: TuneState, key: PageKey): TuneResult {
  if (state.reloading) return key.escape ? { state, effect: { kind: 'close' } } : { state };
  return state.draft === undefined ? browseKey(state, key) : draftKey(state, state.draft, key);
}

/**
 * Whether a key may act the moment the panel shows: the arrows, esc, and what is typed in an open draft. Any other may
 * be one of what is still being typed in the prompt, and an `r` of that must not take a value back.
 */
export const actsAtOnce = (state: TuneState, key: PageKey): boolean =>
  state.draft === undefined ? !!key.escape || cursorStep(key) !== undefined : !key.enter;

function browseKey(state: TuneState, key: PageKey): TuneResult {
  const { view, cursor } = state;
  if (key.escape) return { state, effect: { kind: 'close' } };
  const step = cursorStep(key);
  if (step !== undefined) return { state: { view, cursor: wrap(cursor + step, view.rows.length) } };
  // Only the plain letters are the panel's: ctrl+l draws the screen again.
  const letter = key.ctrl || key.meta ? '' : key.input;
  if (letter === 'l' && view.reload) return { state, effect: { kind: 'reload' } };
  if (!key.enter && letter !== 'm' && letter !== 'r') return { state };
  const row = view.rows[cursor];
  if (row.locked) return { state: say(state, row.locked, 'error') };
  if (key.enter) return { state: { view, cursor, draft: row.value === undefined ? '' : String(row.value) } };
  return letter === 'r' ? change(state, { kind: 'reset', key: row.key }) : takeMakers(state, row);
}

function takeMakers(state: TuneState, { key, maker }: TuneRow): TuneResult {
  if (!maker) return { state: say(state, 'The maker suggests nothing for this.', 'info') };
  if (maker.value !== undefined) return change(state, { kind: 'set', key, value: maker.value });
  return change(state, { kind: 'reset', key, makers: { text: maker.text } });
}

function draftKey(state: TuneState, draft: string, key: PageKey): TuneResult {
  const { view, cursor } = state;
  if (key.escape) return { state: { view, cursor } };
  if (!key.enter) {
    const edited = editedDraft(draft, key);
    return { state: edited === undefined ? state : { view, cursor, draft: edited } };
  }
  const row = view.rows[cursor];
  const parsed = parseTuneInput(row, draft);
  if (!parsed.ok) return { state: say(state, parsed.error, 'error') };
  return change(state, { kind: 'set', key: row.key, value: parsed.value });
}

/** The panel after a paste, which only adds to an open draft: it moves, changes and saves nothing. */
export function pastedOnTune(state: TuneState, text: string): TuneState {
  if (state.draft === undefined || !text) return state;
  return { view: state.view, cursor: state.cursor, draft: state.draft + text };
}

/**
 * A change, and the row with it until the values are read again: that takes a moment, and an enter pressed meanwhile
 * opens the draft on the new value. What a reset leaves is known only then.
 */
function change({ view, cursor }: TuneState, effect: TuneChange): TuneResult {
  const changed = (row: TuneRow): TuneRow =>
    effect.kind === 'set' ? { ...row, value: effect.value, now: String(effect.value) } : { ...row, value: undefined };
  const rows = view.rows.map((row) => (row.key === effect.key ? changed(row) : row));
  return { state: { view: { ...view, rows }, cursor }, effect };
}

/** What a change did and when it applies, by the values as they were read after it. */
export function appliedMessage(effect: TuneChange, view: TuneView): string {
  const row = view.rows.find((r) => r.key === effect.key);
  const isLoading = row?.group === 'Loading';
  if (isLoading && view.reload) {
    const [done, how] = effect.kind === 'set' ? ['Saved', 'with'] : ['Reset', 'without'];
    return `${done}. Press l to load the model again ${how} it. That empties its prompt cache, and stops a reply in another quail window.`;
  }
  // Every step of a turn is a request of its own, so a turn that is running has the value from its next step on.
  if (effect.kind === 'set')
    return isLoading ? 'Saved. It applies when the model next loads.' : 'Saved. It applies from the next request.';
  if (effect.makers) return `With nothing set, quail already uses the maker's values: ${effect.makers.text}.`;
  return `Reset. What applies now: ${row?.now}.`;
}

/** The mark after a value the owner set, so that it isn't told by its colour alone, and what explains the mark. */
export const SET_MARK = ' ●';
const SET_LEGEND = '● set by you';

/** One row of the list: a group's heading, or a value with its columns padded to stand under each other. */
export type TuneLine =
  | { heading: string }
  | {
      selected: boolean;
      label: string;
      /** What applies now; empty while the row is being typed in, when `draft` stands there with the cursor after it. */
      now: string;
      draft?: string;
      /** The owner set it: SET_MARK follows it. */
      isSet: boolean;
      isLocked: boolean;
      /** The spaces before the maker's column. */
      gap: string;
      /** Empty where the window is too narrow for the column. */
      maker: string;
    };

/** The panel's lines, none wider than the panel. In a short window some parts are left out. */
export interface TuneScreen {
  /** The model's name. */
  title?: string;
  columns?: { label: string; now: string; maker: string };
  lines: TuneLine[];
  help: string[];
  message: string[];
  keys: string[];
  /** Whether there is room for the blank rows. */
  spaced: boolean;
}

/** The columns before a label ("❯ "), and those between two columns of the list. */
const CURSOR_WIDTH = 2;
const GAP = 2;
/** What the column of values takes at least: a mode's temperature, so the next column stays where it is once that is set. */
const NOW_LEAST_WIDTH = '0.2 in code mode'.length;
/** What is left of the labels in the narrowest window. */
const LABEL_LEAST_WIDTH = 6;
/** The panel's blank rows: its padding, and one on either side of the list. */
const BLANK_ROWS = 4;
/** The fewest rows of the list worth showing beside the words. */
const LIST_LEAST_ROWS = 3;

const widest = (texts: string[]) => Math.max(...texts.map(displayWidth));
const pad = (text: string, width: number) => text + ' '.repeat(Math.max(0, width - displayWidth(text)));
const markWidth = (isSet: boolean) => (isSet ? displayWidth(SET_MARK) : 0);
const makerText = (row: TuneRow) => row.maker?.text ?? '–';

/** The width of the first two columns, gaps included, and the heading of the maker's when that one fits. */
interface Columns {
  label: number;
  now: number;
  maker?: string;
}

/**
 * The columns in `inner` columns of text. The maker's gives way first: its heading becomes one word, and then it goes.
 * Next the labels lose their end, and in the narrowest window the values do.
 */
function columnsIn(rows: TuneRow[], inner: number): Columns {
  const label = widest(rows.map((r) => r.label)) + GAP;
  const values = rows.map((r) => displayWidth(r.now) + markWidth(r.value !== undefined));
  const now = Math.max(NOW_LEAST_WIDTH, ...values);
  const room = inner - CURSOR_WIDTH - label - now - GAP;
  const maker = ['maker suggests', 'maker'].find((heading) => widest([heading, ...rows.map(makerText)]) <= room);
  if (maker) return { label, now: now + GAP, maker };
  const cut = Math.max(LABEL_LEAST_WIDTH, Math.min(label, inner - CURSOR_WIDTH - now));
  return { label: cut, now: Math.max(1, inner - CURSOR_WIDTH - cut) };
}

function headings(rows: TuneRow[], { label, now, maker }: Columns): TuneScreen['columns'] {
  const isExplained = rows.some((r) => r.value !== undefined) && displayWidth(SET_LEGEND) < label;
  return { label: pad(isExplained ? SET_LEGEND : '', label), now: pad('now', now), maker: maker ?? '' };
}

function rowLine(row: TuneRow, columns: Columns, selected: boolean, draft?: string): TuneLine {
  const room = columns.now - (columns.maker ? GAP : 0);
  const isSet = row.value !== undefined && draft === undefined;
  // Of a long draft the end shows, where the typing goes on, with a column after it for the cursor.
  const typed = draft === undefined ? undefined : truncateStart(draft, room - 1);
  const now = typed === undefined ? truncateEnd(row.now, room - markWidth(isSet)) : '';
  const taken = typed === undefined ? displayWidth(now) + markWidth(isSet) : displayWidth(typed) + 1;
  return {
    selected,
    label: pad(truncateEnd(row.label, columns.label - 1), columns.label),
    now,
    ...(typed === undefined ? {} : { draft: typed }),
    isSet,
    isLocked: !!row.locked,
    gap: columns.maker ? ' '.repeat(columns.now - taken) : '',
    maker: columns.maker ? makerText(row) : '',
  };
}

/** The keys as the last line names them; in a narrow window that is two lines, which break between two keys. */
function keyLines(editing: boolean, reload: boolean, width: number): string[] {
  const keys = editing
    ? ['enter save', 'ctrl+u clear', 'esc cancel']
    : ['enter change', "m use maker's", 'r reset', ...(reload ? ['l reload'] : []), 'esc close'];
  const unbroken = keys.map((k) => k.replaceAll(' ', '\u00a0')).join('\u00a0· ');
  return wrappedLines(unbroken, width).map((line) => line.replaceAll('\u00a0', ' '));
}

/**
 * The panel fitted into a box `width` columns wide (bar and padding included) and at most `maxRows` rows tall. A
 * fullscreen terminal draws nothing past its last row, so in a short window the parts go by what they are worth: the
 * blank rows first, then the help (sooner beside a message, which is about the same row), the columns' headings, the
 * list but for a few rows round the cursor, the title and the keys, and the end of the message last.
 */
export function tuneScreen(state: TuneState, o: { width: number; maxRows: number }): TuneScreen {
  const { view, cursor, draft } = state;
  const inner = Math.max(1, o.width - BOX.edgeColumns);
  const maxRows = Math.max(1, o.maxRows);
  const row = view.rows[cursor];
  const fields = view.rows.map((r) => ({ section: r.group, row: r }));
  const wanted = pageRows(fields, cursor, Number.POSITIVE_INFINITY).rows.length;

  // The row under the cursor always shows. The rest take their rows in turn, while there are any.
  let left = maxRows - 1;
  const take = (rows: number) => {
    const isRoom = rows <= left;
    if (isRoom) left -= rows;
    return isRoom;
  };
  const said = state.message?.text;
  const message = said && left ? wrappedLines(said, inner, left) : [];
  take(message.length);
  // Counted as they are while nothing is typed, so the list stays as it is when typing starts.
  const keyRows = keyLines(false, view.reload, inner).length;
  const hasKeys = take(keyRows);
  const hasTitle = take(1);
  const least = Math.min(LIST_LEAST_ROWS, wanted, 1 + left);
  take(least - 1);
  const hasColumns = take(1);
  const why = row.locked && row.locked !== said ? wrappedLines(row.locked, inner) : [];
  const words = [...wrappedLines(row.help, inner), ...why];
  const help = words.length + (said ? wanted - least : 0) <= left ? words : [];

  const around = message.length + (hasKeys ? keyRows : 0) + Number(hasTitle) + Number(hasColumns) + help.length;
  const list = listFit({ rows: maxRows, around, blanks: BLANK_ROWS, want: wanted, least: wanted });
  const columns = columnsIn(view.rows, inner);
  const shown = pageRows(fields, cursor, list.rows);
  const lines = shown.rows.map((r, i): TuneLine => {
    if ('heading' in r) return { heading: r.heading };
    const isUnderCursor = i === shown.cursor;
    return rowLine(r.field.row, columns, isUnderCursor, isUnderCursor ? draft : undefined);
  });
  return {
    ...(hasTitle ? { title: truncateEnd(displayText(view.name), inner - 'Tune  '.length) } : {}),
    ...(hasColumns ? { columns: headings(view.rows, columns) } : {}),
    lines,
    help,
    message,
    keys: hasKeys ? keyLines(draft !== undefined, view.reload, inner) : [],
    spaced: list.spaced,
  };
}
