/**
 * The model picker's own state, kept out of React so tests can call it: which chips show, what each chip asks
 * `filterModels` for, the rows and the cursor, and which model a conversation started from home opens on. The
 * matching itself is `filterModels` (src/interaction/models.ts), the same one the terminal's /model list uses.
 */
import {
  factsHint,
  filterModels,
  type ModelChoice,
  type ModelFilter,
  type ModelLocation,
  modelLabs,
} from '../../src/interaction/models';
import { countOf } from '../../src/util/count';
import { LAB_MARKS, type LabMarkDrawing } from './labmarks';
import { choiceName, modelName } from './modelname';

/** What `models.list` answers with. */
export interface ModelList {
  models: ModelChoice[];
  /** The model each mode starts on unless `session.open` names another. */
  defaults: Record<string, string>;
  /** A hosted catalogue could not be read, so the list may be missing models. */
  incomplete?: boolean;
}

/** A choice in the cost selector. */
export type CostChoice = 'any' | 'free' | 'under1' | 'under5';

/**
 * The cost selector's choices. `maxCost` is the most a million input tokens may cost, in US$, as `filterModels`
 * takes it: 0 keeps the free models only, and the labels say "input" because the output price is not compared.
 */
export const COST_OPTIONS: { value: CostChoice; label: string; maxCost?: number }[] = [
  { value: 'any', label: 'Any cost' },
  { value: 'free', label: 'Free', maxCost: 0 },
  { value: 'under1', label: 'Input under $1/M', maxCost: 1 },
  { value: 'under5', label: 'Input under $5/M', maxCost: 5 },
];

/** What the picker's controls hold. */
export interface PickerFilter {
  text: string;
  /** The pressed location chip; neither pressed is every model. */
  location?: ModelLocation;
  /** A lab as `ModelChoice.lab` names it; '' is any lab. */
  lab: string;
  cost: CostChoice;
}

/** The picker as it opens: nothing typed and every model listed. */
export const EMPTY_FILTER: PickerFilter = { text: '', lab: '', cost: 'any' };

/** The line under the filters when a catalogue could not be read. */
export const INCOMPLETE_TEXT = "Some models may be missing: a provider's list could not be read.";

/** What the empty filter box says: how many models it filters. */
export const filterHint = (models: number): string => `${countOf(models, 'model')}: type to filter`;

/** The line in place of the rows when the filters leave none. */
export const EMPTY_TEXT = 'No models match. Clear a filter.';

/** The line in place of the rows when there are no models at all. It names what both the Mac and the cloud can do. */
export const NO_MODELS_TEXT =
  'No models to show. Install one with /model in the terminal, or set a provider’s key (OPENROUTER_API_KEY), then open this menu again.';

/**
 * How many rows the picker draws at a time. OpenRouter alone lists several hundred models, and each row is a mark, a
 * name and a line of facts, so the list draws a page and the next one as the owner scrolls near its end (moreRows).
 */
export const PAGE = 60;

/** How many rows to draw after the owner nears the end of `drawn`: a page more, or every match when fewer are left. */
export function moreRows(drawn: number, total: number): number {
  return Math.min(total, drawn + PAGE);
}

/** Whether the Local and Remote chips show: only when the list has both, since one alone would filter nothing. */
export function showsLocation(models: ModelChoice[]): boolean {
  return models.some((m) => m.location === 'local') && models.some((m) => m.location === 'remote');
}

/** The filter after a location chip is pressed: that location alone, or every model when it was already pressed. */
export function toggleLocation(filter: PickerFilter, location: ModelLocation): PickerFilter {
  return { ...filter, location: filter.location === location ? undefined : location };
}

/** The Lab selector's options: any lab, then each lab the list holds. */
export function labOptions(models: ModelChoice[]): { value: string; label: string }[] {
  return [{ value: '', label: 'Any lab' }, ...modelLabs(models).map((lab) => ({ value: lab, label: lab }))];
}

/**
 * The controls as `filterModels` takes them. A location or lab the list has no control for is left out: a reloaded
 * list that lost its local models, or the lab that was chosen, must not leave a filter on that nothing shows.
 */
export function modelFilter(models: ModelChoice[], filter: PickerFilter): ModelFilter {
  const maxCost = COST_OPTIONS.find((o) => o.value === filter.cost)?.maxCost;
  return {
    text: filter.text,
    ...(filter.location && showsLocation(models) ? { location: filter.location } : {}),
    ...(filter.lab && models.some((m) => m.lab === filter.lab) ? { lab: filter.lab } : {}),
    ...(maxCost === undefined ? {} : { maxCost }),
  };
}

/** One row of the picker. */
export interface PickerRow {
  /** The model's whole id, shown under its name: the one thing that tells two quantisations of a model apart. */
  id: string;
  /** Its readable name (web/src/modelname.ts). */
  name: string;
  /** The model's facts and details: "qwen · remote · $0.20/$0.80 per M · 262k context". */
  hint: string;
  /** The model in use: the conversation's, the one chosen on home, or the one a setting holds. */
  current: boolean;
  /** The model is loaded, so it answers without a load first: a tag says so, and `hint` leaves the word out. */
  loaded: boolean;
  /** The lab that made it, as `labOf` names it ('unknown' when it can't tell): the row draws its mark (labMark). */
  lab: string;
}

/** A model's details as their words: "loaded · vision" is ['loaded', 'vision']. */
const details = (m: Pick<ModelChoice, 'detail'>): string[] => (m.detail ?? '').split(' · ').filter(Boolean);

/**
 * Whether a model is loaded in quail's llama-server, so it answers without a load first. The engine says so with a
 * word among the model's details (`folderChoice` in src/interaction/modellist.ts), which is all the list carries.
 */
export function isLoaded(m: Pick<ModelChoice, 'detail'>): boolean {
  return details(m).includes('loaded');
}

/**
 * The list once the model is unloaded, which holds until a fresh one is read: no row says Loaded. An unload frees every
 * model the list marks, not one alone.
 */
export function withoutLoaded(list: ModelList): ModelList {
  const unmarked = (m: ModelChoice): ModelChoice => ({
    ...m,
    detail: details(m)
      .filter((d) => d !== 'loaded')
      .join(' · '),
  });
  return { ...list, models: list.models.map((m) => (isLoaded(m) ? unmarked(m) : m)) };
}

/**
 * Where the button that unloads goes: on the row of the one model that is loaded, or in one place for all of them, since
 * an unload frees them all. Whatever the filters hide counts too.
 */
export function unloadPlace({ models }: Pick<ModelList, 'models'>): 'row' | 'all' | undefined {
  const loaded = models.filter(isLoaded).length;
  if (loaded === 0) return undefined;
  return loaded === 1 ? 'row' : 'all';
}

/** Where a model sorts in the picker: the one in use, then a loaded one, then the rest. */
const placeOf = (m: ModelChoice, current: string | undefined): number => (m.id === current ? 0 : isLoaded(m) ? 1 : 2);

/**
 * The models in the order the picker lists them: the one in use first, where the button that opened the picker
 * named it, then the loaded one, which answers at once, then the rest in the list's own order.
 */
export function pickerOrder(models: ModelChoice[], current?: string): ModelChoice[] {
  return [...models].sort((a, b) => placeOf(a, current) - placeOf(b, current));
}

/**
 * A model as `filterModels` reads it here: with the name its row shows among the words it matches, so typing a word
 * of either the name or the id finds it (the id is matched already).
 */
const withName = (m: ModelChoice): ModelChoice => ({ ...m, label: `${m.label} ${choiceName(m)}` });

/**
 * The rows that pass the filter, in the picker's order, the first `limit` of them (a page unless given), and how many
 * more matched, which the list draws as the owner scrolls to them.
 */
export function pickerRows(
  models: ModelChoice[],
  filter: PickerFilter,
  current?: string,
  limit = PAGE,
): { rows: PickerRow[]; hidden: number } {
  const matches = pickerOrder(filterModels(models.map(withName), modelFilter(models, filter)), current);
  const rows = matches.slice(0, limit).map((m) => ({
    id: m.id,
    name: choiceName(m),
    hint: [factsHint(m), ...details(m).filter((d) => d !== 'loaded')].filter(Boolean).join(' · '),
    current: m.id === current,
    loaded: isLoaded(m),
    lab: m.lab,
  }));
  return { rows, hidden: matches.length - rows.length };
}

/**
 * The mark a row draws for its lab, or nothing for 'unknown' and a lab the table has no mark for, which get a plain
 * circle instead. Only the table's own keys count: a lab a provider names "constructor" is not Object's.
 */
export function labMark(lab: string): LabMarkDrawing | undefined {
  return Object.hasOwn(LAB_MARKS, lab) ? LAB_MARKS[lab] : undefined;
}

/**
 * How tall the model menu is when the window has room for it: the filter box, the chips and about fourteen rows, so
 * scrolling several hundred models is not a peephole. A short window gives it less (menuRoom).
 */
export const MENU_HEIGHT = 600;

/**
 * How wide the model menu is: room for a model's name with its tags and its id with the facts on one line each, so
 * most rows don't wrap. Popover caps it at the window's width.
 */
export const MENU_WIDTH = 560;

/** The space kept between the menu and the window's edge, and its button, so its shadow is not cut off. */
const MENU_MARGIN = 16;

/** The least height the menu takes in a window with no room at all: the filter box and a row, scrolled. */
const MENU_LEAST = 120;

/** A trigger's box, as getBoundingClientRect reports it. */
export interface TriggerBox {
  top: number;
  bottom: number;
}

/**
 * Which side of its button the model menu opens on: below when `wanted` fits under the button, else above when it
 * fits over it, else whichever side has more room. The composer sits at the window's bottom, so its menus open
 * above; Settings' buttons near the top open theirs below.
 */
export function menuPlacement(trigger: TriggerBox, viewportHeight: number, wanted: number): 'above' | 'below' {
  const below = viewportHeight - trigger.bottom;
  const above = trigger.top;
  if (below >= wanted) return 'below';
  if (above >= wanted) return 'above';
  return above > below ? 'above' : 'below';
}

/**
 * How tall the model menu may be on the side it opens: what it wants, or the room on that side less a margin when
 * that is less, so it is never cut off by the window's edge. Its list scrolls within it.
 */
export function menuRoom(
  trigger: TriggerBox,
  viewportHeight: number,
  placement: 'above' | 'below',
  wanted: number,
): number {
  const room = (placement === 'above' ? trigger.top : viewportHeight - trigger.bottom) - MENU_MARGIN;
  return Math.max(MENU_LEAST, Math.min(wanted, Math.floor(room)));
}

/** Whether the picker is open, and which opening its contents belong to (none before the first). */
export interface PickerOpening {
  open: boolean;
  opening: number;
}

/** The picker before it has ever opened: nothing in it yet. */
export const NEVER_OPENED: PickerOpening = { open: false, opening: 0 };

/**
 * The picker's opening once `open` is as given. Each opening is a new one, so its contents mount afresh (no filter,
 * the highlight on the current model); closing keeps the opening, so the contents stay while the picker shuts, rather
 * than leave it an empty box for the shut's few frames.
 */
export function followOpen(was: PickerOpening, open: boolean): PickerOpening {
  if (open === was.open) return was;
  return { open, opening: open ? was.opening + 1 : was.opening };
}

/** Where the cursor starts: on the current model when it is listed, else on the first row. */
export function startCursor(rows: PickerRow[]): number {
  return Math.max(
    0,
    rows.findIndex((r) => r.current),
  );
}

/** The cursor after an arrow key, kept inside a list of `count` rows (which typing may have just shortened). */
export function moveCursor(cursor: number, key: 'ArrowDown' | 'ArrowUp', count: number): number {
  const next = Math.min(cursor, count - 1) + (key === 'ArrowDown' ? 1 : -1);
  return Math.max(0, Math.min(next, count - 1));
}

/**
 * The model home's picker shows for a mode: the one the owner picked last (readPickedModel), else the mode's default,
 * which changing the mode moves. Unknown until the list loads, and for a mode the engine names no default for.
 */
export function chosenModel(
  mode: string,
  defaults: Record<string, string> | undefined,
  picked?: string,
): string | undefined {
  return picked ?? defaults?.[mode];
}

/**
 * The `model` a conversation started from home names in `session.open`: the owner's pick, or nothing when there is
 * none or it is the mode's default, which the engine opens without reading the model list.
 */
export function modelToOpen(
  mode: string,
  defaults: Record<string, string> | undefined,
  picked?: string,
): string | undefined {
  return picked !== undefined && picked !== defaults?.[mode] ? picked : undefined;
}

/**
 * What a model button shows: the model's short name (Ornith 1.5 35B-A3B for smoke/Ornith-1.5-35B-A3B), from its
 * catalogue when `models` holds one for it, else read from the id (modelName); "Model" before it is known. The id
 * goes in the button's tooltip (modelTip).
 */
export function modelLabel(models: readonly ModelChoice[] | undefined, id: string | undefined): string {
  if (!id) return 'Model';
  return modelName(id, models);
}

/**
 * A model button's tooltip: the model's full id, which its short name leaves out, then what pressing it does. While
 * a turn runs the button is off, since /model waits for quail to finish, and the tooltip says what to do instead.
 */
export function modelTip(id: string | undefined, o: { busy?: boolean } = {}): string {
  const does = o.busy
    ? 'Wait for quail to finish, or stop the turn, to change the model.'
    : 'Change the model (/model)';
  return id ? `${id} · ${does}` : does;
}

/**
 * The command that moves a running conversation to a model, sent through `command.invoke`: `/model <id>`, which sets
 * the session's model exactly as picking a row in the terminal's /model list does.
 */
export function switchLine(id: string): string {
  return `/model ${id}`;
}

/** The localStorage key for the model the owner picked last, which every new conversation opens on. */
export const PICKED_MODEL_KEY = 'quail.model';

/**
 * The model the owner picked last, in Home's picker or a conversation's, or undefined when none was picked or the
 * browser blocks storage. It holds whatever the mode, and through restarts, until another is picked: a pick that
 * went back to the mode's default with each new conversation was a pick lost.
 */
export function readPickedModel(storage: Pick<Storage, 'getItem'> | undefined): string | undefined {
  try {
    const id = storage?.getItem(PICKED_MODEL_KEY)?.trim();
    return id ? id : undefined;
  } catch {
    return undefined;
  }
}

/** Remembers the model the owner picked. A full or blocked storage keeps it for this visit only. */
export function writePickedModel(storage: Pick<Storage, 'setItem'> | undefined, id: string): void {
  try {
    storage?.setItem(PICKED_MODEL_KEY, id);
  } catch {
    // Kept in the page's state for this visit only.
  }
}

/**
 * The remembered pick while the model list still offers it (or has not loaded yet), else undefined, so Home falls
 * back to the mode's default: a model removed since would refuse every new conversation.
 */
export function offeredPick(
  picked: string | undefined,
  models: readonly Pick<ModelChoice, 'id'>[] | undefined,
): string | undefined {
  if (picked === undefined || models === undefined) return picked;
  return models.some((m) => m.id === picked) ? picked : undefined;
}

/**
 * The last model list the engine gave this page. Reading it is not cheap (on the Mac the engine asks the llama
 * router and Ollama about each model, and a hosted catalogue is a request), so home shows this at once instead of
 * asking on every visit, and a picker that opens reads a fresh one. It lives as long as the page: signing out
 * replaces the document.
 */
let remembered: ModelList | undefined;

export function rememberedModels(): ModelList | undefined {
  return remembered;
}

export function rememberModels(list: ModelList): void {
  remembered = list;
}

/** Drops the remembered list, so the next page that shows a model reads it again. */
export function forgetModels(): void {
  remembered = undefined;
}

/**
 * Whether to ask the engine for the list now: always when a picker opens or the page asks for a fresh one
 * (`refresh`: Settings, after a setting that changes the list), and on home (`eager`, which shows a model before any
 * picker opens) only when nothing is remembered.
 */
export function readsList(o: {
  open: boolean;
  eager: boolean;
  cached: ModelList | undefined;
  refresh?: boolean;
}): boolean {
  return o.open || o.refresh === true || (o.eager && !o.cached);
}

/**
 * What a picker shows: the fresh list once it arrives, the remembered one until then. A read that failed leaves the
 * remembered list on screen, and its error shows only when there is no list at all.
 */
export function modelsToShow(
  cached: ModelList | undefined,
  loaded: { data?: ModelList; error?: string },
): { data?: ModelList; error?: string } {
  const data = loaded.data ?? cached;
  if (data) return { data };
  return loaded.error ? { error: loaded.error } : {};
}

/**
 * Whether a line sent to a conversation changes a mode's default model (`/model save`), which makes the remembered
 * defaults wrong: home would show the old default while the engine opens on the new one.
 */
export function changesDefaults(line: string): boolean {
  return /^\/model\s+save\s*$/.test(line);
}

/**
 * How the screen reader's line names a row: its readable name, with its id when another row shown has the same name
 * (two quantisations of one model), then its tags, as the row shows them: "Ornith 35B (loaded, in use)".
 */
export function spokenRow(row: PickerRow, shown: PickerRow[]): string {
  const shared = shown.some((r) => r.id !== row.id && r.name === row.name);
  const tags = [row.loaded && 'loaded', row.current && 'in use'].filter(Boolean);
  return `${shared ? `${row.name}, ${row.id}` : row.name}${tags.length > 0 ? ` (${tags.join(', ')})` : ''}`;
}

/**
 * Whether Right Arrow in the filter box goes to the button that unloads: only from the end of the text, where the caret
 * has nowhere to go, and without a modifier, which selects or moves by a word.
 */
export function leavesText(
  key: { key: string; shiftKey?: boolean; altKey?: boolean; metaKey?: boolean; ctrlKey?: boolean },
  box: Pick<HTMLInputElement, 'value' | 'selectionStart' | 'selectionEnd'>,
): boolean {
  if (key.key !== 'ArrowRight' || key.shiftKey || key.altKey || key.metaKey || key.ctrlKey) return false;
  return box.selectionStart === box.value.length && box.selectionEnd === box.value.length;
}

/**
 * What a screen reader hears as the list changes: how many models match, and the row the arrows are on. Every match
 * is in reach (the arrows and scrolling draw the rest), so the count is all of them. `rightArrow` is the button that
 * key goes to, where there is one: nothing else says how to reach it from the filter box.
 */
export function liveLine(
  shown: number,
  hidden: number,
  highlighted: string | undefined,
  rightArrow?: string | false,
): string {
  if (shown === 0 || !highlighted) return EMPTY_TEXT;
  const total = shown + hidden;
  const count = total === 1 ? '1 model matches' : `${total} models match`;
  return `${count}. ${highlighted} is highlighted.${rightArrow ? ` Right Arrow goes to ${rightArrow}.` : ''}`;
}
