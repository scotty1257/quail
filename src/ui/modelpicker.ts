import { basename } from 'node:path';
import { factsHint, localChoice } from '../interaction/models';
import type { HfModel, HfModelDetails, HfQuant } from '../models/hf';
import { parseQuantName } from '../models/hf';
import type { LocalModel } from '../models/local';
import type { PullSource } from '../models/pull';
import { folded } from '../store/match';
import { gb } from '../util/bytes';
import { ago, tildify } from '../util/format';
import { displayText } from '../util/text';
import type { SelectItem } from './components';
import { displayWidth, truncateEnd } from './graphemes';
import { textRows } from './viewport';

/**
 * The /model picker's state and screens, kept out of Ink so tests can drive them: a stack of views (the model list,
 * then Find's query, results and a repo's details, a pull in progress, a model loading), a reducer for keys
 * (`pickerKey`) and one for what the async work reports back (`pickerEvent`), and `pickerScreen`, which turns the
 * state into plain lines for the panel to colour. The work itself (search, details, pull, load) is run by
 * modelbrowser.ts from the effects pickerKey returns. Nothing here touches the network or the disk.
 */

/** One row of the model list: an installed local model, any other choice (Ollama, hosted, connect), or Find. */
export type ListEntry =
  | { kind: 'local'; label: string; value: string; hint: string; model: LocalModel }
  | { kind: 'other'; label: string; value: string; hint?: string }
  | { kind: 'find'; label: string; value: string; hint: string };

/** The value of the Find row; no model is called this. */
export const FIND_VALUE = '__find';

/** A short note under the current view: what went wrong, or what happened. */
export interface Message {
  text: string;
  tone: 'ok' | 'warn' | 'error' | 'info';
}

/**
 * One screen of the picker. `seq` marks the async work a view waits on: an event whose seq doesn't match the view on
 * top is stale (the user went back or started something else) and is dropped.
 */
export type View =
  | { name: 'list'; cursor: number; filter: string }
  | { name: 'query'; draft: string }
  | { name: 'searching'; query: string; seq: number }
  | { name: 'results'; query: string; results: HfModel[]; cursor: number }
  | { name: 'fetching'; repo: string; seq: number }
  | { name: 'details'; details: HfModelDetails; cursor: number; vision: boolean }
  | {
      name: 'local';
      model: LocalModel;
      seq: number;
      source?: PullSource;
      hf?: HfModelDetails;
      hfState: 'reading' | 'loading' | 'none' | 'ok' | 'error';
      hfError?: string;
    }
  /** `downloaded` is set once the files are in, while llama-server is checked: esc then closes, keeping the model. */
  | { name: 'pulling'; repo: string; quant: string; line: string; seq: number; stopping?: boolean; downloaded?: string }
  /** `listed`: the running llama-server lists the new model (or none runs), so it can be loaded now. */
  | {
      name: 'pulled';
      repo: string;
      quant: string;
      id: string;
      dir: string;
      projector: boolean;
      listed: boolean;
      note?: string;
    }
  | { name: 'loading'; id: string; value: string; seq: number }
  | { name: 'loadFailed'; value: string; text: string };

export interface PickerState {
  entries: ListEntry[];
  /** The views, the one shown last. Never empty while the picker is open. */
  stack: View[];
  message?: Message;
  /** The last seq handed out. */
  seq: number;
}

/** What the controller must do after a key: start some work, stop it, switch model, or close the picker. */
export type Effect =
  | { kind: 'search'; query: string; seq: number }
  | { kind: 'details'; repo: string; seq: number }
  | { kind: 'localDetails'; model: LocalModel; seq: number }
  | { kind: 'pull'; repo: string; quant: string; projector: boolean; seq: number }
  /** Switch the session to `value`, loading it first when it is a local model not in memory. */
  | { kind: 'switch'; value: string; model?: LocalModel; seq: number }
  /** Hand `value` to the caller as chosen and close (a hosted model, a Connect… row, or a switch anyway). */
  | { kind: 'select'; value: string; notice?: Message }
  | { kind: 'cancel' }
  | { kind: 'close'; notice?: Message };

/** What async work reports back. */
export type PickerEvent =
  | { kind: 'searched'; seq: number; results: HfModel[] }
  | { kind: 'details'; seq: number; details: HfModelDetails }
  | { kind: 'source'; seq: number; source?: PullSource }
  | { kind: 'progress'; seq: number; line: string }
  /** The files are in; llama-server is being checked. */
  | { kind: 'downloaded'; seq: number; id: string }
  | { kind: 'pulled'; seq: number; id: string; dir: string; projector: boolean; listed: boolean; note?: string }
  | { kind: 'stopped'; seq: number; folder: string }
  | { kind: 'failed'; seq: number; message: string };

/** The keys the picker reacts to, from Ink's useInput. */
export interface PickerKey {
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

export type KeyResult = { state: PickerState; effect?: Effect };

/** The picker as /model opens it: the list, cursor on the first row. */
export function initialState(entries: ListEntry[]): PickerState {
  return { entries, stack: [{ name: 'list', cursor: 0, filter: '' }], seq: 0 };
}

/**
 * The model list's rows: installed local models first, then the other choices as /model built them, then Find.
 * `current` is the session's model, marked "(current)".
 */
export function listEntries(local: LocalModel[], others: SelectItem<string>[], current: string): ListEntry[] {
  // The session's local model stays choosable even when its folder is gone (or the router names it differently).
  const gone =
    current.startsWith('local/') &&
    !local.some((m) => `local/${m.id}` === current) &&
    !others.some((o) => o.value === current);
  return [
    ...local.map((m) => localEntry(m, current)),
    ...(gone ? [localEntry({ id: current.slice('local/'.length), status: 'unloaded' }, current, false)] : []),
    ...others.map((o) => ({ kind: 'other' as const, ...o })),
    {
      kind: 'find',
      label: 'Find a model on Hugging Face…',
      value: FIND_VALUE,
      hint: 'search, read about and download GGUF models',
    },
  ];
}

/**
 * An installed model's row: `local/<id>` with its lab, "local" and "free" (the facts the filter matches, as on every
 * other row), then its quant (from the file name), size, and loaded and vision marks.
 */
export function localEntry(m: LocalModel, current: string, inFolder = true): ListEntry {
  const value = `local/${m.id}`;
  const hint = [
    factsHint(localChoice(m)),
    inFolder ? undefined : 'not in the models folder',
    m.path ? parseQuantName(m.path) : undefined,
    m.size ? size(m.size) : undefined,
    m.status === 'loaded' ? 'loaded' : m.status === 'loading' ? 'loading' : undefined,
    m.vision ? 'vision' : undefined,
    value === current ? '(current)' : undefined,
  ]
    .filter(Boolean)
    .join(' · ');
  return { kind: 'local', label: displayText(value), value, hint: displayText(hint), model: m };
}

/** A size for a row: GB for models, MB for the tiny test ones. */
const size = (n: number) => (n >= 1e9 ? gb(n) : `${Math.max(1, Math.round(n / 1e6))} MB`);

/** The list rows that match the filter, in order; Find is always last, so a search can start from what was typed. */
export function shownEntries(entries: ListEntry[], filter: string): ListEntry[] {
  const words = folded(filter).split(/\s+/).filter(Boolean);
  if (!words.length) return entries;
  return entries.filter((e) => {
    if (e.kind === 'find') return true;
    const hay = folded(`${e.label} ${e.hint ?? ''}`);
    return words.every((w) => hay.includes(w));
  });
}

/** The quants the details view offers: those with every part on the Hub (an incomplete split quant can't load). */
export const offeredQuants = (d: HfModelDetails): HfQuant[] => d.quants.filter((q) => q.complete);

/** The view on screen. */
export const top = (s: PickerState): View => s.stack[s.stack.length - 1];
const push = (s: PickerState, v: View): PickerState => ({ ...s, stack: [...s.stack, v], message: undefined });
const replaceTop = (s: PickerState, v: View): PickerState => ({ ...s, stack: [...s.stack.slice(0, -1), v] });
const pop = (s: PickerState, message?: Message): PickerState => ({ ...s, stack: s.stack.slice(0, -1), message });
const step = (key: PickerKey): -1 | 1 | undefined =>
  key.up || (key.ctrl && key.input === 'p') ? -1 : key.down || (key.ctrl && key.input === 'n') ? 1 : undefined;
const wrap = (i: number, n: number) => (n ? (i + n) % n : 0);
/** Ctrl+u, which empties what was typed, as it does in the prompt box. */
const clears = (key: PickerKey) => !!key.ctrl && key.input === 'u';
/** A key that types text: printable, without ctrl or meta. */
const typed = (key: PickerKey) =>
  !!key.input && !key.ctrl && !key.meta && !key.tab && /^[\p{L}\p{N}\p{P}\p{S} ]+$/u.test(key.input);

/**
 * Whether a key chooses something in the view on top (switch, download, connect) rather than moving, typing or going
 * back. The panel lets one through only once the view has been seen (useShownFor).
 */
export function choosesIn(state: PickerState, key: PickerKey): boolean {
  const view = top(state);
  if (view.name === 'query') return false; // Enter starts a search, and a number is part of what is typed
  return !!key.enter || (view.name === 'list' && !view.filter && /^[1-9]$/.test(key.input));
}

/** The picker's reaction to one key: the next state, and the work to start when there is some. */
export function pickerKey(state: PickerState, key: PickerKey): KeyResult {
  const view = top(state);
  switch (view.name) {
    case 'list':
      return listKey(state, view, key);
    case 'query':
      return queryKey(state, view, key);
    case 'results':
      return resultsKey(state, view, key);
    case 'details':
      return detailsKey(state, view, key);
    case 'local':
      if (key.escape) return { state: pop(state), effect: { kind: 'cancel' } };
      if (key.enter) return switchTo(state, view.model);
      return { state };
    case 'pulling':
      if (key.escape && view.downloaded)
        return { state, effect: { kind: 'close', notice: downloadedNotice(view.downloaded) } };
      if (!key.escape || view.stopping) return { state };
      return { state: replaceTop(state, { ...view, stopping: true }), effect: { kind: 'cancel' } };
    case 'pulled':
      // A server that doesn't list the model yet can't load it: switch, and keep its note in the transcript.
      if (key.enter && !view.listed)
        return {
          state,
          effect: {
            kind: 'select',
            value: `local/${view.id}`,
            ...(view.note ? { notice: { text: view.note, tone: 'info' as const } } : {}),
          },
        };
      if (key.enter) return switchTo(state, { id: view.id, status: 'unloaded' });
      if (key.escape) return { state, effect: { kind: 'close', notice: downloadedNotice(view.id) } };
      return { state };
    case 'loading':
      if (!key.escape) return { state };
      return {
        state: pop(state, {
          text: `Stopped waiting for ${view.id}. llama-server may already have unloaded the model you were using, and goes on loading ${view.id}.`,
          tone: 'info',
        }),
        effect: { kind: 'cancel' },
      };
    case 'loadFailed':
      if (key.enter) return { state, effect: { kind: 'select', value: view.value } };
      if (key.escape) return { state: pop(state) };
      return { state };
    default:
      // searching, fetching: esc stops waiting and goes back.
      if (key.escape) return { state: pop(state), effect: { kind: 'cancel' } };
      return { state };
  }
}

/** The picker after a paste, which only adds to the list's filter or to the search: it picks and downloads nothing. */
export function pickerPaste(state: PickerState, text: string): PickerState {
  const view = top(state);
  if (!text) return state;
  if (view.name === 'list') return replaceTop(state, { ...view, filter: view.filter + text, cursor: 0 });
  if (view.name === 'query') return replaceTop(state, { ...view, draft: view.draft + text });
  return state;
}

function listKey(state: PickerState, view: Extract<View, { name: 'list' }>, key: PickerKey): KeyResult {
  const shown = shownEntries(state.entries, view.filter);
  const cur = Math.min(view.cursor, Math.max(0, shown.length - 1));
  const set = (v: Partial<typeof view>): KeyResult => ({ state: replaceTop(state, { ...view, ...v }) });
  const d = step(key);
  if (d) return set({ cursor: wrap(cur + d, shown.length) });
  if (key.escape) {
    if (view.filter) return set({ filter: '', cursor: 0 });
    return { state, effect: { kind: 'close' } };
  }
  if (key.enter) return shown[cur] ? choose(state, shown[cur], view.filter) : { state };
  if (key.right) {
    const e = shown[cur];
    if (e?.kind !== 'local') return { state };
    const seq = state.seq + 1;
    return {
      state: push({ ...state, seq }, { name: 'local', model: e.model, seq, hfState: 'reading' }),
      effect: { kind: 'localDetails', model: e.model, seq },
    };
  }
  if (key.backspace) return set({ filter: view.filter.slice(0, -1), cursor: 0 });
  if (clears(key)) return set({ filter: '', cursor: 0 });
  if (!view.filter && /^[1-9]$/.test(key.input) && Number(key.input) <= shown.length)
    return choose(state, shown[Number(key.input) - 1], '');
  if (typed(key)) return set({ filter: view.filter + key.input, cursor: 0 });
  return { state };
}

/** What to say when the picker closes after a download: where the model is and how to use it. */
const downloadedNotice = (id: string): Message => ({
  text: `Downloaded local/${id}: /model local/${id} switches to it`,
  tone: 'ok',
});

/** Enter on a list row: Find opens the query (with what was typed as the filter), a local model switches, others select. */
function choose(state: PickerState, e: ListEntry, filter: string): KeyResult {
  if (e.kind === 'find') return { state: push(state, { name: 'query', draft: filter.trim() }) };
  if (e.kind === 'local') return switchTo(state, e.model);
  return { state, effect: { kind: 'select', value: e.value } };
}

/** Switch to a local model: the controller loads it first when it isn't in memory. */
function switchTo(state: PickerState, model: LocalModel): KeyResult {
  const value = `local/${model.id}`;
  if (model.status === 'loaded') return { state, effect: { kind: 'switch', value, model, seq: state.seq } };
  const seq = state.seq + 1;
  return {
    state: push({ ...state, seq }, { name: 'loading', id: model.id, value, seq }),
    effect: { kind: 'switch', value, model, seq },
  };
}

function queryKey(state: PickerState, view: Extract<View, { name: 'query' }>, key: PickerKey): KeyResult {
  if (key.escape) return { state: pop(state) };
  if (key.enter) {
    const query = view.draft.trim();
    if (!query) return { state };
    const seq = state.seq + 1;
    return {
      state: push({ ...state, seq }, { name: 'searching', query, seq }),
      effect: { kind: 'search', query, seq },
    };
  }
  if (key.backspace) return { state: replaceTop(state, { ...view, draft: view.draft.slice(0, -1) }) };
  if (clears(key)) return { state: replaceTop(state, { ...view, draft: '' }) };
  if (typed(key)) return { state: replaceTop(state, { ...view, draft: view.draft + key.input }) };
  return { state };
}

function resultsKey(state: PickerState, view: Extract<View, { name: 'results' }>, key: PickerKey): KeyResult {
  if (key.escape) return { state: pop(state) };
  const d = step(key);
  if (d) return { state: replaceTop(state, { ...view, cursor: wrap(view.cursor + d, view.results.length) }) };
  if (!key.enter || !view.results[view.cursor]) return { state };
  const repo = view.results[view.cursor].id;
  const seq = state.seq + 1;
  return { state: push({ ...state, seq }, { name: 'fetching', repo, seq }), effect: { kind: 'details', repo, seq } };
}

function detailsKey(state: PickerState, view: Extract<View, { name: 'details' }>, key: PickerKey): KeyResult {
  if (key.escape) return { state: pop(state) };
  const quants = offeredQuants(view.details);
  const d = step(key);
  if (d) {
    const next = { ...view, cursor: wrap(view.cursor + d, quants.length) };
    return { state: { ...replaceTop(state, next), message: undefined } };
  }
  if (key.input === 'v' && !key.ctrl && !key.meta && view.details.projectors.length)
    return { state: replaceTop(state, { ...view, vision: !view.vision }) };
  const q = quants[view.cursor];
  if (!key.enter || !q) return { state };
  const seq = state.seq + 1;
  const repo = view.details.id;
  return {
    state: push(
      { ...state, seq },
      {
        name: 'pulling',
        repo,
        quant: q.name,
        line: `${q.name}  starting…`,
        seq,
      },
    ),
    effect: { kind: 'pull', repo, quant: q.name, projector: view.vision, seq },
  };
}

/** The picker's reaction to what async work reports. Stale reports (for a view no longer on top) are dropped. */
export function pickerEvent(state: PickerState, event: PickerEvent): PickerState {
  const view = top(state);
  if (!view || !('seq' in view) || view.seq !== event.seq) return state;
  switch (event.kind) {
    case 'searched':
      if (view.name !== 'searching') return state;
      return replaceTop(state, { name: 'results', query: view.query, results: event.results, cursor: 0 });
    case 'details':
      if (view.name === 'fetching') {
        return replaceTop(state, {
          name: 'details',
          details: event.details,
          cursor: startQuant(event.details),
          vision: false,
        });
      }
      if (view.name === 'local') return replaceTop(state, { ...view, hf: event.details, hfState: 'ok' });
      return state;
    case 'source':
      if (view.name !== 'local') return state;
      return replaceTop(state, { ...view, source: event.source, hfState: event.source ? 'loading' : 'none' });
    case 'progress':
      if (view.name !== 'pulling') return state;
      return replaceTop(state, { ...view, line: event.line });
    case 'downloaded':
      if (view.name !== 'pulling') return state;
      return replaceTop(state, { ...view, line: 'Downloaded. Checking llama-server…', downloaded: event.id });
    case 'pulled':
      if (view.name !== 'pulling') return state;
      return replaceTop(state, {
        name: 'pulled',
        repo: view.repo,
        quant: view.quant,
        id: event.id,
        dir: event.dir,
        projector: event.projector,
        listed: event.listed,
        note: event.note,
      });
    case 'stopped':
      if (view.name !== 'pulling') return state;
      return pop(state, {
        text: `Stopped. What was downloaded is kept as .part files in ${tildify(event.folder)}: choose ${view.quant} again to resume.`,
        tone: 'info',
      });
    case 'failed':
      return failed(state, view, event.message);
  }
}

function failed(state: PickerState, view: View, message: string): PickerState {
  const error: Message = { text: message, tone: 'error' };
  if (view.name === 'searching') return { ...replaceTop(state, { name: 'query', draft: view.query }), message: error };
  if (view.name === 'local') return replaceTop(state, { ...view, hfState: 'error', hfError: message });
  if (view.name === 'loading')
    return { ...replaceTop(state, { name: 'loadFailed', value: view.value, text: message }), message: undefined };
  return pop(state, error);
}

/** Where the details cursor starts: on Q4_K_M, the quant quail is tuned around, else the top. */
function startQuant(d: HfModelDetails): number {
  return Math.max(
    0,
    offeredQuants(d).findIndex((q) => q.name === 'Q4_K_M'),
  );
}

// ── screens ───────────────────────────────────────────────────────────────────

/** One line of a screen: its text, how to colour it, and whether the cursor is on it. */
export interface Line {
  text: string;
  tone?: 'text' | 'muted' | 'faint' | 'accent' | 'ok' | 'warn' | 'error';
  selected?: boolean;
  /** A dimmer second part, after the text (a list row's hint). */
  hint?: string;
}

export interface Screen {
  title: string;
  lines: Line[];
  footer: string;
}

export interface ScreenOptions {
  now?: number;
  /** How many rows of a list are shown at once; the rest scroll. */
  visible?: number;
  /** Columns for a list row, gutter excluded: longer rows are cut with an ellipsis. */
  width?: number;
}

/** The picker as plain lines: what the panel draws for the view on top. */
export function pickerScreen(state: PickerState, o: ScreenOptions = {}): Screen {
  const screen = viewScreen(state, top(state), o);
  if (state.message) screen.lines.push({ text: '' }, { text: state.message.text, tone: messageTone(state.message) });
  // Everything shown came partly from the Hub, a folder name or an error: no terminal escapes, no line breaks.
  return {
    title: displayText(screen.title),
    footer: displayText(screen.footer),
    lines: screen.lines.map((l) => fitRow(l, o.width)),
  };
}

/**
 * The picker drawn in at most `rows` rows: the list shows fewer models when the lines round it (a model's summary, a
 * filter, keys that wrap in a narrow window) need the room, so the highlighted one and the keys stay on screen.
 */
export function fitPicker(
  state: PickerState,
  o: { width: number; visible: number; rows: number; now?: number },
): Screen {
  const screen = pickerScreen(state, o);
  const listed = screen.lines.filter((l) => l.selected !== undefined).length;
  const around = [screen.title, ...screen.lines.filter((l) => l.selected === undefined).map((l) => l.text)];
  const over = textRows([...around, screen.footer], o.width + GUTTER) + listed - o.rows;
  return over > 0 && listed > 1 ? pickerScreen(state, { ...o, visible: Math.max(1, listed - over) }) : screen;
}

/** The columns of a list row's cursor. */
const GUTTER = 2;

/** A line cleaned for the terminal; a list row (one with a cursor gutter) is cut to the width so it never wraps. */
function fitRow(line: Line, width: number | undefined): Line {
  const text = displayText(line.text);
  const hint = line.hint === undefined ? undefined : displayText(line.hint);
  const clean = { ...line, text, ...(hint !== undefined ? { hint } : {}) };
  if (width === undefined || line.selected === undefined) return clean;
  // The gutter (two columns) is drawn by the panel, outside the width given here.
  const cutText = truncateEnd(text, width);
  if (hint === undefined) return { ...clean, text: cutText };
  const room = width - displayWidth(cutText) - 1;
  return { ...clean, text: cutText, hint: room > 0 ? truncateEnd(hint, room) : '' };
}

const messageTone = (m: Message): Line['tone'] =>
  m.tone === 'error' ? 'error' : m.tone === 'warn' ? 'warn' : m.tone === 'ok' ? 'ok' : 'muted';

function viewScreen(state: PickerState, view: View, o: ScreenOptions): Screen {
  const visible = o.visible ?? 12;
  switch (view.name) {
    case 'list': {
      const shown = shownEntries(state.entries, view.filter);
      const cur = Math.min(view.cursor, Math.max(0, shown.length - 1));
      const lines: Line[] = view.filter
        ? [{ text: `filter: ${view.filter}  ${shown.length - 1} of ${state.entries.length - 1}`, tone: 'accent' }]
        : [];
      const local = shown[cur]?.kind === 'local';
      lines.push(
        ...windowed(shown, cur, visible).map(({ item, index }) => ({
          text:
            item.kind === 'find' && view.filter.trim() ? `Find “${view.filter.trim()}” on Hugging Face…` : item.label,
          hint: item.hint,
          selected: index === cur,
          tone: item.kind === 'find' ? ('accent' as const) : undefined,
        })),
      );
      return {
        title: 'Choose a model',
        lines,
        footer: `↑↓ select · enter choose${local ? ' · → details' : ''} · type to filter · esc ${view.filter ? 'clear filter' : 'close'}`,
      };
    }
    case 'query':
      return {
        title: 'Find a model on Hugging Face',
        lines: [
          { text: `Search: ${view.draft}█` },
          { text: 'GGUF models only, most downloaded first.', tone: 'faint' },
        ],
        footer: 'enter search · esc back',
      };
    case 'searching':
      return {
        title: 'Find a model on Hugging Face',
        lines: [{ text: `Searching for “${view.query}”…`, tone: 'muted' }],
        footer: 'esc back',
      };
    case 'results': {
      if (!view.results.length)
        return {
          title: `Hugging Face: “${view.query}”`,
          lines: [{ text: 'No GGUF models match. Try fewer or other words.', tone: 'muted' }],
          footer: 'esc back',
        };
      const now = o.now ?? Date.now();
      const lines = windowed(view.results, view.cursor, visible).map(({ item, index }) => ({
        text: item.id,
        hint: resultHint(item, now),
        selected: index === view.cursor,
      }));
      return { title: `Hugging Face: “${view.query}”`, lines, footer: '↑↓ select · enter details · esc back' };
    }
    case 'fetching':
      return {
        title: view.repo,
        lines: [{ text: 'Reading its page on Hugging Face…', tone: 'muted' }],
        footer: 'esc back',
      };
    case 'details':
      return detailsScreen(view, visible);
    case 'local':
      return localScreen(view);
    case 'pulling':
      return {
        title: `Downloading ${view.repo}`,
        lines: [{ text: view.line }, ...(view.stopping ? [{ text: 'Stopping…', tone: 'muted' as const }] : [])],
        footer: view.downloaded ? 'esc close (the download is done)' : 'esc stop (what is downloaded is kept)',
      };
    case 'pulled':
      return {
        title: `Downloaded ${view.repo} ${view.quant}`,
        lines: [
          { text: `✓ It is local/${view.id}, in ${tildify(view.dir)}`, tone: 'ok' },
          ...(view.projector
            ? [{ text: 'With its vision projector: it can see images.', tone: 'muted' as const }]
            : []),
          ...(view.note ? [{ text: view.note, tone: 'muted' as const }] : []),
        ],
        footer: `enter switch to local/${view.id} · esc close`,
      };
    case 'loading':
      return {
        title: `Loading ${view.id}…`,
        lines: [{ text: 'llama-server is reading it into memory. A big model takes a few seconds.', tone: 'muted' }],
        footer: 'esc stop waiting',
      };
    case 'loadFailed':
      return {
        title: `Couldn't load ${view.value}`,
        lines: [{ text: view.text, tone: 'error' }],
        footer: 'enter switch anyway · esc back',
      };
  }
}

/** The rows of `items` to show with the cursor at `cursor`: up to `visible`, keeping the cursor near the middle. */
export function windowed<T>(items: T[], cursor: number, visible: number): { item: T; index: number }[] {
  const offset = Math.max(0, Math.min(cursor - Math.floor(visible / 2), items.length - visible));
  return items.slice(offset, offset + visible).map((item, k) => ({ item, index: offset + k }));
}

/** A search hit's facts: downloads, likes and how long ago it was updated (or created). */
export function resultHint(m: HfModel, now = Date.now()): string {
  const when = Date.parse(m.lastModified ?? m.createdAt ?? '');
  return [`↓ ${count(m.downloads)}`, `♥ ${count(m.likes)}`, Number.isFinite(when) ? ago(when, now) : undefined]
    .filter(Boolean)
    .join(' · ');
}

/** 4914842 → 4.9M, 2921 → 2.9k, 12 → 12. */
export function count(n: number): string {
  if (n >= 1e6) return `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(n >= 1e4 ? 0 : 1)}k`;
  return String(n);
}

/** A quant's row: its name and size. Whether it fits in memory is the user's call, so the row doesn't say. */
export function quantRow(q: HfQuant, width: number): Line {
  const bytes = q.size === undefined ? 'size unknown' : size(q.size);
  return { text: `${q.name.padEnd(width)}  ${bytes.padStart(8)}` };
}

/** The facts line of a repo: parameters, context, license and architecture, whichever the Hub gave. */
export function factsLine(d: HfModelDetails): string {
  return [
    d.parameters ? `${params(d.parameters)} parameters` : undefined,
    d.contextLength
      ? `${d.contextLength >= 1024 ? `${Math.round(d.contextLength / 1024)}K` : d.contextLength} context`
      : undefined,
    d.license ? `license ${d.license}` : undefined,
    d.architecture ? `architecture ${d.architecture}` : undefined,
  ]
    .filter(Boolean)
    .join(' · ');
}

/** 9197093888 → 9.2B, 35e9 → 35B, 600e6 → 600M. */
function params(n: number): string {
  if (n >= 1e9) return `${(n / 1e9).toFixed(n >= 1e10 ? 0 : 1)}B`;
  return `${Math.round(n / 1e6)}M`;
}

function detailsScreen(view: Extract<View, { name: 'details' }>, visible: number): Screen {
  const d = view.details;
  const lines: Line[] = [];
  if (d.summary) lines.push({ text: d.summary, tone: 'muted' });
  const facts = factsLine(d);
  if (facts) lines.push({ text: facts, tone: 'faint' });
  lines.push({ text: `↓ ${count(d.downloads)} · ♥ ${count(d.likes)}`, tone: 'faint' });
  if (d.gated)
    lines.push({
      text: `Gated: accept its terms at huggingface.co/${d.id} and set HF_TOKEN before downloading.`,
      tone: 'warn',
    });
  lines.push({ text: '' });
  const quants = offeredQuants(d);
  if (!quants.length) lines.push({ text: 'No complete GGUF quants to download in this repo.', tone: 'muted' });
  const width = Math.max(0, ...quants.map((q) => q.name.length));
  for (const { item, index } of windowed(quants, view.cursor, visible))
    lines.push({ ...quantRow(item, width), selected: index === view.cursor });
  if (d.projectors.length)
    lines.push({ text: '' }, { text: `${view.vision ? '[x]' : '[ ]'} with vision projector (v)`, tone: 'accent' });
  return {
    title: d.id,
    lines,
    footer: `↑↓ select · enter download${d.projectors.length ? ' · v vision' : ''} · esc back`,
  };
}

function localScreen(view: Extract<View, { name: 'local' }>): Screen {
  const m = view.model;
  const status = m.status === 'loaded' ? 'loaded' : m.status === 'loading' ? 'loading' : 'on disk';
  const quant = m.path ? parseQuantName(m.path) : undefined;
  const lines: Line[] = [
    { text: `Status   ${status}` },
    ...(m.path ? [{ text: `File     ${tildify(m.path)}` }] : []),
    ...(m.size ? [{ text: `Size     ${size(m.size)}` }] : []),
    ...(quant ? [{ text: `Quant    ${quant}` }] : []),
    {
      text: `Vision   ${m.projector ? `yes (${basename(m.projector)})${m.vision === false ? ', after a llama-server restart' : ''}` : 'no'}`,
    },
  ];
  if (view.source)
    lines.push({
      text: `From     ${view.source.repo} ${view.source.quant}${view.source.projector ? ' with its projector' : ''}`,
    });
  lines.push({ text: '' });
  if (view.hfState === 'none')
    lines.push({ text: "Not downloaded by quail, so its Hugging Face page isn't known.", tone: 'faint' });
  else if (view.hfState === 'loading' || view.hfState === 'reading')
    lines.push({ text: 'Reading its page on Hugging Face…', tone: 'muted' });
  else if (view.hfState === 'error')
    lines.push({ text: `Couldn't read its Hugging Face page: ${view.hfError}`, tone: 'warn' });
  else if (view.hf) {
    if (view.hf.summary) lines.push({ text: view.hf.summary, tone: 'muted' });
    const facts = factsLine(view.hf);
    if (facts) lines.push({ text: facts, tone: 'faint' });
  }
  return { title: `local/${m.id}`, lines, footer: 'enter switch to it · esc back' };
}
