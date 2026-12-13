import { Badge } from '@astryxdesign/core/Badge';
import { Button } from '@astryxdesign/core/Button';
import { Dialog, DialogHeader } from '@astryxdesign/core/Dialog';
import { List, ListItem } from '@astryxdesign/core/List';
import { Selector } from '@astryxdesign/core/Selector';
import { Text } from '@astryxdesign/core/Text';
import { TextInput } from '@astryxdesign/core/TextInput';
import { ToggleButton } from '@astryxdesign/core/ToggleButton';
import { type KeyboardEvent, type ReactNode, useEffect, useRef, useState } from 'react';
import type { ModelLocation } from '../../../src/interaction/models';
import type { Connection } from '../connection';
import {
  COST_OPTIONS,
  type CostChoice,
  EMPTY_FILTER,
  EMPTY_TEXT,
  INCOMPLETE_TEXT,
  labOptions,
  type ModelList,
  moveCursor,
  type PickerFilter,
  pickerRows,
  showsLocation,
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

const LOCATIONS: { value: ModelLocation; label: string }[] = [
  { value: 'local', label: 'Local' },
  { value: 'remote', label: 'Remote' },
];

/**
 * The picker's contents: the filter box, the chips (Local and Remote when the list has both, Lab and cost), then a
 * row per model with its facts under its name. Typing filters, the arrows move the highlight, Enter picks it. While
 * the list loads it says so, and a list that could not be read offers a retry.
 */
export function ModelPickerPanel({
  loaded,
  current,
  onPick,
  initial = EMPTY_FILTER,
}: {
  loaded: Loaded<ModelList | undefined>;
  /** The model to mark: the conversation's, or the one chosen on home. */
  current?: string;
  onPick: (id: string) => void;
  /** The filters the picker opens with; none unless told otherwise. */
  initial?: PickerFilter;
}): ReactNode {
  if (loaded.data) return <ModelRows list={loaded.data} current={current} onPick={onPick} initial={initial} />;
  if (loaded.error) return <LoadError what="models" error={loaded.error} onRetry={loaded.reload} />;
  return <Loading text="Loading models…" />;
}

function ModelRows({
  list,
  current,
  onPick,
  initial,
}: {
  list: ModelList;
  current?: string;
  onPick: (id: string) => void;
  initial: PickerFilter;
}): ReactNode {
  const [filter, setFilter] = useState(initial);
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
    listRef.current?.querySelector('.menu-selected')?.scrollIntoView?.({ block: 'nearest' });
  }, [cursor, rows.length]);

  const onKeyDown = (e: KeyboardEvent) => {
    // Enter picks the highlighted row, unless it is confirming an input method's composition.
    if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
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
        // The picker opened because the owner asked to choose, so typing is next.
        hasAutoFocus
        onChange={(text) => change({ ...filter, text })}
        onKeyDown={onKeyDown}
      />
      <div className="model-filters">
        {showsLocation(list.models) &&
          LOCATIONS.map((l) => (
            <ToggleButton
              key={l.value}
              size="sm"
              label={l.label}
              isPressed={filter.location === l.value}
              onPressedChange={() => change(toggleLocation(filter, l.value))}
            />
          ))}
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
      {list.incomplete && <Text type="supporting">{INCOMPLETE_TEXT}</Text>}
      <div ref={listRef} className="model-rows">
        {rows.length === 0 && (
          <div className="model-empty">
            <Text type="supporting">{EMPTY_TEXT}</Text>
            <Button variant="ghost" size="sm" label="Clear filters" onClick={() => change(EMPTY_FILTER)} />
          </div>
        )}
        <List aria-label="Models">
          {rows.map((row, i) => (
            <ListItem
              key={row.id}
              label={row.label}
              description={row.hint && <Text type="supporting">{row.hint}</Text>}
              endContent={row.current ? <Badge variant="neutral" label="current" /> : undefined}
              className={i === cursor ? 'menu-selected' : undefined}
              onClick={() => onPick(row.id)}
            />
          ))}
        </List>
      </div>
      {hidden > 0 && <Text type="supporting">{hidden} more: type or filter to narrow the list.</Text>}
    </div>
  );
}

/**
 * The model picker as a dialog, the same on home and from a conversation's status line. Escape or a click outside
 * closes it, and focus goes back to the button that opened it. Its contents mount when it opens, so each opening
 * starts with no filter and the highlight on the current model.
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
  const onOpenChange = (isOpen: boolean) => {
    if (!isOpen) onClose();
  };
  return (
    <Dialog isOpen={open} onOpenChange={onOpenChange} width={560} padding={4}>
      <DialogHeader title="Model" onOpenChange={onOpenChange} />
      {open && <ModelPickerPanel {...panel} />}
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
  // Read each time the picker opens: a model pulled or a key added since the last time is in the list.
  const loaded = useLoad(
    async () => (shown ? loadModels(connection.request.bind(connection) as Request) : undefined),
    [shown],
  );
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
