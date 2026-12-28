import { Badge } from '@astryxdesign/core/Badge';
import { Button } from '@astryxdesign/core/Button';
import { List, ListItem } from '@astryxdesign/core/List';
import { Selector } from '@astryxdesign/core/Selector';
import { Text } from '@astryxdesign/core/Text';
import { TextInput } from '@astryxdesign/core/TextInput';
import { ToggleButton } from '@astryxdesign/core/ToggleButton';
import { isImeKeyEvent } from '@astryxdesign/core/utils';
import {
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { ModelLocation } from '../../../src/interaction/models';
import type { Connection } from '../connection';
import { desktopBridge } from '../desktop';
import { useFocusAfter } from '../focus';
import {
  COST_OPTIONS,
  type CostChoice,
  EMPTY_FILTER,
  EMPTY_TEXT,
  forgetModels,
  INCOMPLETE_TEXT,
  labOptions,
  leavesText,
  liveLine,
  type ModelList,
  modelsToShow,
  moreRows,
  moveCursor,
  NO_MODELS_TEXT,
  PAGE,
  type PickerFilter,
  type PickerRow,
  pickerRows,
  readsList,
  rememberedModels,
  rememberModels,
  showsLocation,
  spokenRow,
  startCursor,
  switchLine,
  toggleLocation,
  unloadPlace,
  withoutLoaded,
  writePickedModel,
} from '../modelpicker';
import { rowAction } from '../rowname';
import { browserStorage } from '../theme';
import { coarsePointer } from '../viewport';
import { LabMark } from './LabMark';
import { MenuPopover } from './MenuPopover';
import { LoadError, type Loaded, Loading, type Request, ResultLine, useLoad, usePending } from './page';

/** The model list as a page holds it, for a picker to show. */
export type LoadedModels = Loaded<ModelList | undefined> & {
  /**
   * Takes the loaded model out of memory and reads the list again; resolves to what the engine says about it, and
   * rejects with why it didn't. Only in the desktop app: the engine takes it from nobody else.
   */
  unload?: () => Promise<string>;
};

/** Asks the engine for the models a conversation can run on, with each mode's default. */
export async function loadModels(request: Request): Promise<ModelList> {
  const r = await request('models.list', {});
  return { models: r.models, defaults: r.defaults, incomplete: r.incomplete === true };
}

/**
 * The model list for a page: the remembered one at once, and a fresh read when `open` turns true (a picker opened)
 * or, with `eager` (home, which names a model before any picker opens), when nothing is remembered yet. `refresh`
 * reads it again now: the list on screen stays until the new one arrives and replaces the remembered one. A refresh
 * that fails forgets the remembered list, which may be out of date, so the next page that shows a model reads it.
 */
export function useModels(
  request: Request,
  o: { open: boolean; eager: boolean },
): LoadedModels & { refresh: () => void } {
  const refreshing = useRef(false);
  const loaded = useLoad(async () => {
    const refresh = refreshing.current;
    refreshing.current = false;
    if (!readsList({ ...o, cached: rememberedModels(), refresh })) return undefined;
    try {
      const list = await loadModels(request);
      rememberModels(list);
      return list;
    } catch (e) {
      if (refresh) forgetModels();
      throw e;
    }
  }, [o.open]);
  const { reload } = loaded;
  const refresh = useCallback(() => {
    refreshing.current = true;
    reload();
  }, [reload]);
  const unload = useCallback(async () => {
    try {
      return (await request('models.unload', {})).note;
    } finally {
      refresh(); // also when it failed: some of it may have worked
    }
  }, [request, refresh]);
  return { ...modelsToShow(rememberedModels(), loaded), reload, refresh, ...(desktopBridge() ? { unload } : {}) };
}

/** The line in place of the rows when the filters leave none, with the way back. */
export function EmptyRows({ onClear }: { onClear: () => void }): ReactNode {
  return (
    <div className="model-empty">
      <Text type="supporting">{EMPTY_TEXT}</Text>
      <Button variant="ghost" size="sm" label="Clear filters" onClick={onClear} />
    </div>
  );
}

/**
 * A row's readable name, then its tags: Loaded on the model that answers without a load first, so it stands out
 * from the rest, and In use on the model the button named.
 */
function RowName({ row }: { row: PickerRow }): ReactNode {
  return (
    <span className="model-row-name">
      <span>{row.name}</span>
      {row.loaded && <Badge className="model-tag" variant="neutral" label="Loaded" />}
      {row.current && <Badge className="model-tag" variant="neutral" label="In use" />}
    </span>
  );
}

/** What an Unload button does, wherever it is. */
interface UnloadProps {
  isRunning: boolean;
  onPress: () => void;
  /** Any key that goes back to the filter box. */
  onLeave: (e: KeyboardEvent) => void;
  /** Takes the focus when the button goes, as the Loaded marks do. */
  next: () => HTMLElement | null;
}

/**
 * Unload on the one loaded model's row (`name`), a button of its own beside the one that picks the model, or else
 * Unload all, for every loaded model. The filter box's Right Arrow comes here.
 */
function UnloadButton({
  name,
  isRunning,
  onPress,
  onFocus,
  onLeave,
  next,
}: UnloadProps & { name?: string; onFocus?: () => void }): ReactNode {
  const button = useRef<HTMLButtonElement>(null);
  useFocusAfter(button, next);
  const idle = name === undefined ? UNLOAD_ALL : 'Unload';
  const label = isRunning ? 'Unloading…' : idle;
  return (
    <Button
      ref={button}
      className="model-unload"
      variant="secondary"
      size="sm"
      label={label}
      aria-label={name === undefined ? label : rowAction(label, name)}
      isDisabled={isRunning}
      onClick={onPress}
      onFocus={onFocus}
      onKeyDown={onLeave}
    />
  );
}

const UNLOAD_ALL = 'Unload all';

const LOCATIONS: { value: ModelLocation; label: string }[] = [
  { value: 'local', label: 'Local' },
  { value: 'remote', label: 'Remote' },
];

/**
 * The picker's contents: the filter box, the chips (Local and Remote when the list has both, Lab and cost), then a
 * row per model: its readable name, with its whole id and its facts under it. Typing filters, the arrows move the
 * highlight, Enter picks it. In the app a loaded model's row has Unload, or with more than one loaded there is one
 * Unload all above the rows; Right Arrow reaches either. While the list loads it says so, and a list that could not be
 * read offers a retry.
 */
export function ModelPickerPanel({
  loaded,
  current,
  onPick,
  onEscape,
}: {
  loaded: LoadedModels;
  /** The model to mark: the conversation's, or the one chosen on home. */
  current?: string;
  onPick: (id: string) => void;
  /** Escape in the filter box: the menu closes. */
  onEscape?: () => void;
}): ReactNode {
  if (loaded.data) {
    const { data, unload } = loaded;
    return <ModelRows list={data} current={current} onPick={onPick} onEscape={onEscape} onUnload={unload} />;
  }
  if (loaded.error) return <LoadError what="models" error={loaded.error} onRetry={loaded.reload} />;
  return <Loading text="Loading models…" />;
}

function ModelRows({
  list: read,
  current,
  onPick,
  onEscape,
  onUnload,
}: {
  list: ModelList;
  current?: string;
  onPick: (id: string) => void;
  onEscape?: () => void;
  onUnload?: LoadedModels['unload'];
}): ReactNode {
  const [isUnloading, run] = usePending();
  const [unloaded, setUnloaded] = useState<{ text: string; nth: number; list?: ModelList }>();
  // The list on screen is from before the unload until the next one is read.
  const list = useMemo(() => (unloaded?.list === read ? withoutLoaded(read) : read), [unloaded, read]);
  const unloadsAt = onUnload && unloadPlace(list);
  const [filter, setFilter] = useState(EMPTY_FILTER);
  // Until a key, a filter or the pointer moves it, the highlight is on the current model.
  const [moved, setMoved] = useState<{ to: number; byPointer?: boolean }>();
  // How many rows are drawn: a page, and a page more each time the list nears its end.
  const [limit, setLimit] = useState(PAGE);
  const { rows, hidden } = pickerRows(list.models, filter, current, limit);
  const total = rows.length + hidden;
  // Nothing to filter: the line about clearing a filter would send the owner looking for one.
  const none = list.models.length === 0;
  const cursor = Math.max(0, Math.min(moved?.to ?? startCursor(rows), rows.length - 1));
  // A changed filter is a new list, so the highlight goes back to its first row and the list to its first page.
  const change = (next: PickerFilter) => {
    setFilter(next);
    setMoved({ to: 0 });
    setLimit(PAGE);
  };

  const panelRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const endRef = useRef<HTMLDivElement>(null);
  // The marker after the last drawn row: once it scrolls within a few rows of view, the next page is drawn, so the
  // whole list scrolls without drawing several hundred rows up front.
  useEffect(() => {
    const end = endRef.current;
    if (!end || hidden === 0 || typeof IntersectionObserver !== 'function') return;
    const watch = new IntersectionObserver(
      (seen) => seen.some((e) => e.isIntersecting) && setLimit((n) => moreRows(n, total)),
      { root: listRef.current, rootMargin: '0px 0px 400px 0px' },
    );
    watch.observe(end);
    return () => watch.disconnect();
  }, [hidden, total]);

  // The highlight, or a new filter, brings its row into view. A page drawn as the owner scrolls does not: it would pull
  // the list back up to the highlight. Nor does the pointer: the row it is on is in sight, and showing the rest of one
  // the list's edge cuts would move the rows from under it.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the highlight is the trigger; the effect reads the DOM.
  useEffect(() => {
    if (moved?.byPointer) return;
    listRef.current?.querySelector('.model-cursor')?.scrollIntoView?.({ block: 'nearest' });
  }, [cursor, moved, filter]);

  const latest = useRef(read);
  latest.current = read;
  const unload = (press: NonNullable<typeof onUnload>) =>
    run(async () => {
      const say = (text: string, list?: ModelList) => setUnloaded((was) => ({ text, nth: (was?.nth ?? 0) + 1, list }));
      try {
        say(await press(), latest.current);
        // The rows change places without the mark, so the highlight goes back to where the list opens.
        setMoved(undefined);
      } catch (e) {
        say((e as Error).message);
      }
    });

  // Escape closes the menu and gives the focus back to its button. The press is claimed here, so Astryx's layer
  // stack (which honours a claimed press) does not close it a second time, and no Escape handler further out (the
  // dock's, which leaves an edit) acts on it too. An input method's Escape cancels its composition instead.
  const escapes = (e: KeyboardEvent): boolean => {
    if (e.key !== 'Escape' || !onEscape || isImeKeyEvent(e.nativeEvent)) return false;
    e.preventDefault();
    e.stopPropagation();
    onEscape();
    return true;
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if (escapes(e)) return;
    // Enter picks the highlighted row, unless it is confirming an input method's composition.
    if (e.key === 'Enter' && !isImeKeyEvent(e.nativeEvent)) {
      e.preventDefault();
      if (rows[cursor]) onPick(rows[cursor].id);
      return;
    }
    if (e.key === 'ArrowRight' && leavesText(e, e.target as HTMLInputElement) && !isImeKeyEvent(e.nativeEvent)) {
      const button = panelRef.current?.querySelector<HTMLElement>(
        unloadsAt === 'all' ? '.model-unload' : '.model-cursor .model-unload',
      );
      if (button) e.preventDefault();
      button?.focus();
      return;
    }
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    // The arrows reach past the last drawn row too: the next page is drawn under it.
    const atEnd = e.key === 'ArrowDown' && cursor === rows.length - 1 && hidden > 0;
    if (atEnd) setLimit(moreRows(limit, total));
    setMoved({ to: atEnd ? cursor + 1 : moveCursor(cursor, e.key, rows.length) });
  };
  const filterBox = () => panelRef.current?.querySelector('input') ?? null;
  // On Unload, Left Arrow goes back to the filter box, and the other two arrows go on moving the highlight.
  const leaveUnload = (e: KeyboardEvent) => {
    if (escapes(e) || !['ArrowLeft', 'ArrowUp', 'ArrowDown'].includes(e.key)) return;
    filterBox()?.focus();
    if (e.key === 'ArrowLeft') e.preventDefault();
    else onKeyDown(e);
  };
  const unloading: UnloadProps | undefined = onUnload && {
    isRunning: isUnloading,
    onPress: () => void unload(onUnload),
    onLeave: leaveUnload,
    next: filterBox,
  };

  return (
    <div ref={panelRef} className="model-picker">
      <TextInput
        type="search"
        label="Filter models"
        isLabelHidden
        placeholder={`${list.models.length} models: type to filter`}
        value={filter.text}
        // The picker opened because the owner asked to choose, so typing is next; on a touch screen, reading is.
        hasAutoFocus={!coarsePointer()}
        onChange={(text) => change({ ...filter, text })}
        onKeyDown={onKeyDown}
      />
      {/* Two groups, so a narrow menu wraps between them: the chips on one row, both selectors on the next. */}
      <div className="model-filters">
        {showsLocation(list.models) && (
          <div className="model-filter-group">
            {LOCATIONS.map((l) => (
              <ToggleButton
                key={l.value}
                className="chip"
                size="sm"
                label={l.label}
                isPressed={filter.location === l.value}
                onPressedChange={() => change(toggleLocation(filter, l.value))}
              />
            ))}
          </div>
        )}
        <div className="model-filter-group">
          <Selector
            label="Lab"
            isLabelHidden
            size="sm"
            variant="ghost"
            value={filter.lab}
            onChange={(lab) => change({ ...filter, lab: lab ?? '' })}
            options={labOptions(list.models)}
          />
          <Selector
            label="Cost"
            isLabelHidden
            size="sm"
            variant="ghost"
            value={filter.cost}
            onChange={(cost) => change({ ...filter, cost: (cost ?? 'any') as CostChoice })}
            options={COST_OPTIONS.map(({ value, label }) => ({ value, label }))}
          />
        </div>
        {unloading && unloadsAt === 'all' && <UnloadButton {...unloading} />}
      </div>
      {list.incomplete && <Text type="supporting">{INCOMPLETE_TEXT}</Text>}
      {onUnload && <ResultLine text={unloaded?.text} nth={unloaded?.nth} />}
      <div ref={listRef} className="model-rows">
        {none && <Text type="supporting">{NO_MODELS_TEXT}</Text>}
        {!none && rows.length === 0 && <EmptyRows onClear={() => change(EMPTY_FILTER)} />}
        <List aria-label="Models">
          {rows.map((row, i) => (
            <ListItem
              key={row.id}
              startContent={<LabMark lab={row.lab} />}
              label={<RowName row={row} />}
              description={
                <Text type="supporting" className="model-row-id">
                  {[row.id, row.hint].filter(Boolean).join(' · ')}
                </Text>
              }
              endContent={
                unloading &&
                unloadsAt === 'row' &&
                row.loaded && (
                  <UnloadButton {...unloading} name={row.name} onFocus={() => i !== cursor && setMoved({ to: i })} />
                )
              }
              className={i === cursor ? 'model-cursor' : undefined}
              aria-current={i === cursor ? 'true' : undefined}
              // The pointer and the arrows move one highlight, so two rows never look chosen.
              onMouseMove={() => i !== cursor && setMoved({ to: i, byPointer: true })}
              onClick={() => onPick(row.id)}
            />
          ))}
        </List>
        {hidden > 0 && <div ref={endRef} className="model-rows-end" aria-hidden="true" />}
      </div>
      {/* The filter box keeps focus while the arrows move, so the highlight is read out from here. */}
      <p className="sr-only" aria-live="polite">
        {none
          ? NO_MODELS_TEXT
          : liveLine(
              rows.length,
              hidden,
              rows[cursor] && spokenRow(rows[cursor], rows),
              onUnload && rows[cursor]?.loaded && (unloadsAt === 'all' ? UNLOAD_ALL : 'its Unload button'),
            )}
      </p>
    </div>
  );
}

/** The props every model menu takes: whether it is open, the button it opens at, and what picking or closing does. */
interface ModelPickerProps {
  open: boolean;
  /** The menu closed without a pick: Escape, a press outside, or a second press on its button. */
  onClose: () => void;
  /** A press on its button opened it: Popover owns the toggle, so the button has no click handler of its own. */
  onOpen: () => void;
  /** The button the menu opens at, which toggles it and takes the focus back when it closes. */
  anchorRef: RefObject<HTMLElement | null>;
  /** False while the button must open nothing (a slash command's question is showing). */
  enabled?: boolean;
  loaded: LoadedModels;
  current?: string;
  onPick: (id: string) => void;
}

/**
 * The model picker as a menu at the button that opens it (MenuPopover), the same on home, in a conversation's status
 * line and in Settings. Its contents mount afresh at each opening, so each starts with no filter and the highlight on
 * the current model.
 */
export function ModelPicker({
  open,
  onClose,
  onOpen,
  anchorRef,
  enabled = true,
  ...panel
}: ModelPickerProps): ReactNode {
  return (
    <MenuPopover
      open={open}
      onClose={onClose}
      onOpen={onOpen}
      anchorRef={anchorRef}
      enabled={enabled}
      label="Choose a model"
      // The filter box decides: it takes the focus under a mouse, and not on a touch screen, where the keyboard would
      // cover the list (coarsePointer). Popover's own first-control focus would raise the keyboard there too.
      hasAutoFocus={false}
    >
      {(onEscape) => <ModelPickerPanel {...panel} onEscape={onEscape} />}
    </MenuPopover>
  );
}

/**
 * A conversation's model picker, opened by the status line's model button. Picking a row runs `/model <id>` in the
 * conversation, which is how the terminal's list switches. The engine's own question (a `/model` typed in the
 * composer) comes first: while one waits this picker stays shut, so the two are never on screen together.
 */
export function SessionModelPicker({
  connection,
  sessionId,
  current,
  open,
  blocked,
  onClose,
  onOpen,
  anchorRef,
  onError,
}: {
  connection: Pick<Connection, 'request'>;
  sessionId: string;
  current: string;
  open: boolean;
  /** A slash command's question is showing. */
  blocked: boolean;
  onClose: () => void;
  onOpen: () => void;
  /** The status line's model button. */
  anchorRef: RefObject<HTMLElement | null>;
  onError: (message: string) => void;
}): ReactNode {
  useEffect(() => {
    if (open && blocked) onClose();
  }, [open, blocked, onClose]);
  const shown = open && !blocked;
  // The remembered list shows at once; a fresh read each time the picker opens brings in a model pulled since.
  const request = useMemo(() => connection.request.bind(connection) as Request, [connection]);
  const loaded = useModels(request, { open: shown, eager: false });
  return (
    <ModelPicker
      open={shown}
      onClose={onClose}
      onOpen={onOpen}
      anchorRef={anchorRef}
      enabled={!blocked}
      loaded={loaded}
      current={current}
      onPick={(id) => {
        onClose();
        // A model picked in a conversation is the one new conversations open on too, until another is picked.
        writePickedModel(browserStorage(), id);
        if (id === current) return;
        void connection
          .request('command.invoke', { sessionId, line: switchLine(id) })
          .catch((e: Error) => onError(e.message));
      }}
    />
  );
}
