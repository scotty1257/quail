import { Badge } from '@astryxdesign/core/Badge';
import { Button } from '@astryxdesign/core/Button';
import { Dialog, DialogHeader } from '@astryxdesign/core/Dialog';
import { List, ListItem } from '@astryxdesign/core/List';
import { Selector } from '@astryxdesign/core/Selector';
import { Text } from '@astryxdesign/core/Text';
import { TextInput } from '@astryxdesign/core/TextInput';
import { ToggleButton } from '@astryxdesign/core/ToggleButton';
import { type KeyboardEvent, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ModelLocation } from '../../../src/interaction/models';
import type { Connection } from '../connection';
import {
  COST_OPTIONS,
  type CostChoice,
  EMPTY_FILTER,
  EMPTY_TEXT,
  followOpen,
  forgetModels,
  INCOMPLETE_TEXT,
  labOptions,
  liveLine,
  type ModelList,
  modelsToShow,
  moveCursor,
  NEVER_OPENED,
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
} from '../modelpicker';
import { LoadError, type Loaded, Loading, type Request, useLoad } from './page';

/** Asks the engine for the models a conversation can run on, with each mode's default. */
export async function loadModels(request: Request): Promise<ModelList> {
  const r = await request('models.list', {});
  return {
    models: (r.models as ModelList['models']) ?? [],
    defaults: (r.defaults as ModelList['defaults']) ?? {},
    incomplete: r.incomplete === true,
  };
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
): Loaded<ModelList | undefined> & { refresh: () => void } {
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
  return { ...modelsToShow(rememberedModels(), loaded), reload, refresh };
}

/** A touch screen: focusing the filter box there raises the keyboard over half the list before anything is read. */
function coarsePointer(): boolean {
  return typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;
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

const LOCATIONS: { value: ModelLocation; label: string }[] = [
  { value: 'local', label: 'Local' },
  { value: 'remote', label: 'Remote' },
];

/**
 * The picker's contents: the filter box, the chips (Local and Remote when the list has both, Lab and cost), then a
 * row per model: its readable name, with its whole id and its facts under it. Typing filters, the arrows move the
 * highlight, Enter picks it. While the list loads it says so, and a list that could not be read offers a retry.
 */
export function ModelPickerPanel({
  loaded,
  current,
  onPick,
}: {
  loaded: Loaded<ModelList | undefined>;
  /** The model to mark: the conversation's, or the one chosen on home. */
  current?: string;
  onPick: (id: string) => void;
}): ReactNode {
  if (loaded.data) return <ModelRows list={loaded.data} current={current} onPick={onPick} />;
  if (loaded.error) return <LoadError what="models" error={loaded.error} onRetry={loaded.reload} />;
  return <Loading text="Loading models…" />;
}

function ModelRows({
  list,
  current,
  onPick,
}: {
  list: ModelList;
  current?: string;
  onPick: (id: string) => void;
}): ReactNode {
  const [filter, setFilter] = useState(EMPTY_FILTER);
  // Until a key or a filter moves it, the highlight is on the current model.
  const [moved, setMoved] = useState<number>();
  const { rows, hidden } = pickerRows(list.models, filter, current);
  const cursor = Math.max(0, Math.min(moved ?? startCursor(rows), rows.length - 1));
  // A changed filter is a new list, so the highlight goes back to its first row.
  const change = (next: PickerFilter) => {
    setFilter(next);
    setMoved(0);
  };

  const listRef = useRef<HTMLDivElement>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: the highlight is the trigger; the effect reads the DOM.
  useEffect(() => {
    listRef.current?.querySelector('.model-cursor')?.scrollIntoView?.({ block: 'nearest' });
  }, [cursor, rows.length]);

  const onKeyDown = (e: KeyboardEvent) => {
    // Enter picks the highlighted row, unless it is confirming an input method's composition (Safari reports that
    // Enter after the composition has ended, with only the key code 229 to tell it apart).
    if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229) {
      e.preventDefault();
      if (rows[cursor]) onPick(rows[cursor].id);
      return;
    }
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    setMoved(moveCursor(cursor, e.key, rows.length));
  };

  return (
    <div className="model-picker">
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
      {/* Two groups, so a narrow dialog wraps between them: the chips on one row, both selectors on the next. */}
      <div className="model-filters">
        {showsLocation(list.models) && (
          <div className="model-filter-group">
            {LOCATIONS.map((l) => (
              <ToggleButton
                key={l.value}
                className="pix-l"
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
      </div>
      {list.incomplete && <Text type="supporting">{INCOMPLETE_TEXT}</Text>}
      <div ref={listRef} className="model-rows">
        {rows.length === 0 && <EmptyRows onClear={() => change(EMPTY_FILTER)} />}
        <List aria-label="Models">
          {rows.map((row, i) => (
            <ListItem
              key={row.id}
              label={<RowName row={row} />}
              description={
                <Text type="supporting" className="model-row-id">
                  {[row.id, row.hint].filter(Boolean).join(' · ')}
                </Text>
              }
              className={i === cursor ? 'model-cursor' : undefined}
              aria-current={i === cursor ? 'true' : undefined}
              // The pointer and the arrows move one highlight, so two rows never look chosen.
              onMouseMove={() => i !== cursor && setMoved(i)}
              onClick={() => onPick(row.id)}
            />
          ))}
        </List>
      </div>
      {hidden > 0 && <Text type="supporting">{hidden} more: type or filter to narrow the list.</Text>}
      {/* The filter box keeps focus while the arrows move, so the highlight is read out from here. */}
      <p className="sr-only" aria-live="polite">
        {liveLine(rows.length, hidden, rows[cursor] && spokenRow(rows[cursor], rows))}
      </p>
    </div>
  );
}

/**
 * How tall the picker's dialog may be. Astryx caps a dialog at three quarters of the window, which in a short one
 * (the app's window can be 292px) leaves the list a row or two under the title, the filter box and the chips. So a
 * short window gives the dialog all of itself but a margin, up to the height where the whole picker fits anyway.
 */
const PICKER_MAX_HEIGHT = 'max(75dvh, min(100dvh - var(--spacing-8), calc(var(--spacing-8) * 17)))';

/**
 * The model picker as a dialog, the same on home and from a conversation's status line. Escape closes it, and so
 * does a click or tap on the page behind it: `purpose="info"` is the Astryx dialog that takes a press on its
 * backdrop as a dismissal (a press that starts inside and is dragged out does not count). It is Astryx's default,
 * named here so the picker never becomes a `form` or `required` dialog, which ignore that press. Focus then goes
 * back to the button that opened it. Its contents mount afresh at each opening, so each starts with no filter and
 * the highlight on the current model, and stay while it shuts: `model-dialog-shut` keeps it shown while it
 * fades (see app.css).
 */
export function ModelPicker({
  open,
  onClose,
  ...panel
}: {
  open: boolean;
  onClose: () => void;
  loaded: Loaded<ModelList | undefined>;
  current?: string;
  onPick: (id: string) => void;
}): ReactNode {
  const [shown, setShown] = useState(() => followOpen(NEVER_OPENED, open));
  // Set while rendering, not in an effect, so a new opening's contents are there when the dialog opens.
  if (shown.open !== open) setShown(followOpen(shown, open));
  const onOpenChange = (isOpen: boolean) => {
    if (!isOpen) onClose();
  };
  return (
    <Dialog
      className={open ? 'model-dialog' : 'model-dialog model-dialog-shut'}
      isOpen={open}
      onOpenChange={onOpenChange}
      purpose="info"
      width={560}
      maxHeight={PICKER_MAX_HEIGHT}
    >
      <DialogHeader title={<span className="model-title">Model</span>} onOpenChange={onOpenChange} />
      {shown.opening > 0 && <ModelPickerPanel key={shown.opening} {...panel} />}
    </Dialog>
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
  onError,
}: {
  connection: Pick<Connection, 'request'>;
  sessionId: string;
  current: string;
  open: boolean;
  /** A slash command's question is showing. */
  blocked: boolean;
  onClose: () => void;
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
      loaded={loaded}
      current={current}
      onPick={(id) => {
        onClose();
        if (id === current) return;
        void connection
          .request('command.invoke', { sessionId, line: switchLine(id) })
          .catch((e: Error) => onError(e.message));
      }}
    />
  );
}
