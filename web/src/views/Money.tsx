import { Button } from '@astryxdesign/core/Button';
import { Icon } from '@astryxdesign/core/Icon';
import { IconButton } from '@astryxdesign/core/IconButton';
import { Tab, TabList } from '@astryxdesign/core/TabList';
import {
  type DragEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { addMonths, localDay, monthOf } from '../../../src/money/dates';
import type { WidgetId, WidgetPlace } from '../../../src/money/types';
import type { Connection } from '../connection';
import { carriesFiles, isFolder } from '../filedrop';
import { useFocusAfter } from '../focus';
import { NavArrowLeft, NavArrowRight } from '../icons';
import {
  droppedWidget,
  gridColumns,
  type MoneyReply,
  monthTitle,
  movedWidget,
  type NetWorthRange,
  removedWidgets,
  type Shown,
  WIDGET_NAMES,
} from '../money';
import type { MoneyRoute, MoneyTab } from '../router';
import { rowAction } from '../rowname';
import { useWidth } from '../usewidth';
import { takeFiles } from './Composer';
import { FinanceTabs } from './FinanceParts';
import { type AccountDeeds, addAccountButton, NewAccountForm } from './MoneyAccounts';
import { MoneyBudgets } from './MoneyBudgets';
import { FigureTable } from './MoneyCharts';
import { type Imports, isImporting, MoneyImport, useImports } from './MoneyImport';
import { MoneyInvestments } from './MoneyInvestments';
import { MoneyTransactions } from './MoneyTransactions';
import { WidgetBody, type WidgetProps, widgetTable } from './MoneyWidgets';
import {
  ErrorLine,
  Loading,
  Page,
  type Request,
  Retry,
  RisingBanner,
  useBackInView,
  useBackOnline,
  useLoad,
} from './page';

/*
 * The Money page of the Mac app: its figures, its tabs, the month and the Overview's widgets, which the owner arranges.
 * What the widgets show is in MoneyWidgets.tsx, their charts in MoneyCharts.tsx, and the accounts in MoneyAccounts.tsx.
 * The other tabs and importing have a file each: MoneyTransactions, MoneyBudgets, MoneyInvestments and MoneyImport,
 * whose list to undo is in MoneyImports.
 */

const TABS: [MoneyTab | 'overview', string][] = [
  ['overview', 'Overview'],
  ['transactions', 'Transactions'],
  ['budgets', 'Budgets'],
  ['investments', 'Investments'],
];

export interface MoneyPageProps {
  request: Request;
  connection?: Pick<Connection, 'onState'>;
  route: MoneyRoute;
  /** Goes to another tab or category, which Back leaves again. */
  onGo: (route: MoneyRoute) => void;
  /** Shows another month or filter in place, so Back leaves the page and not a month. */
  onReplace: (route: MoneyRoute) => void;
  /** The clock, which a test sets. */
  now?: () => number;
}

export function MoneyPage({ request, connection, route, onGo, onReplace, now = Date.now }: MoneyPageProps): ReactNode {
  const tab = route.tab ?? 'overview';
  const today = useToday(now);
  const thisMonth = monthOf(today);
  // A month still to come has nothing in it: an address that names one shows this month. The other two tabs are about
  // today, whatever month the transactions are filtered by.
  const isByMonth = tab === 'overview' || tab === 'budgets';
  const month = isByMonth && route.month && route.month < thisMonth ? route.month : thisMonth;
  const figures = useFigures({ request, connection, month, today });
  const { data, isWaiting, error, isLoading, version, changed } = figures;
  const layout = useLayout(request, data?.layout);
  const deeds: AccountDeeds = { request, onChanged: changed, now };
  const imports = useImports(deeds);
  const isBusyImporting = isImporting(imports);
  const picker = useRef<HTMLInputElement>(null);
  const pickFiles = () => picker.current?.click();
  const { isOver, ...dropping } = useFileDrop(imports.add);
  const o = data?.overview;
  // Without an account the page is one invitation, with nothing around it to press instead.
  const isEmpty = o === null;
  const known = o ? { accounts: o.accounts, currency: o.currency } : isEmpty ? { accounts: [] } : undefined;

  const goTo = (next: string) => {
    const named = TABS.find(([key]) => key === next)?.[0];
    if (!named || named === tab) return;
    onGo({
      page: 'money',
      ...(named !== 'overview' && { tab: named }),
      ...(route.month && { month: route.month }),
    });
  };
  const months = (
    <MonthPicker
      month={month}
      last={thisMonth}
      onShow={(to) =>
        onReplace({ page: 'money', ...(route.tab && { tab: route.tab }), ...(to !== thisMonth && { month: to }) })
      }
    />
  );
  return (
    <Page
      title="Money"
      page="money"
      width="wide"
      actions={!isEmpty && <Button variant="primary" label="Import a statement" data-import="" onClick={pickFiles} />}
    >
      <div className="money" data-over={isOver && !isEmpty ? '' : undefined} {...dropping}>
        <input
          ref={picker}
          type="file"
          accept=".csv,.ofx,.qfx,.txt,.tsv"
          multiple
          hidden
          aria-label="Statements to import"
          onChange={(e) => {
            const files = takeFiles(e.target);
            if (files.length > 0) imports.add(files);
          }}
        />
        {error !== undefined && (
          <RisingBanner
            status="error"
            title={error}
            role="alert"
            collapsible={false}
            endContent={
              <Retry label={isLoading ? 'Trying again…' : 'Try again'} isDisabled={isLoading} onRetry={changed} />
            }
          />
        )}
        {isBusyImporting && <MoneyImport imports={imports} known={known} deeds={deeds} />}
        {!isEmpty && (
          <TabList aria-label="Money" value={tab} onChange={goTo} hasDivider>
            {TABS.map(([key, label]) => (
              <Tab key={key} value={key} label={label} />
            ))}
          </TabList>
        )}
        {isEmpty && !isBusyImporting && <NoAccounts deeds={deeds} isOver={isOver} onPick={pickFiles} />}
        {!isEmpty && tab === 'overview' && (data || month !== thisMonth || !error) && (
          <Board data={data} isWaiting={isWaiting} controls={months} layout={layout} onGo={onGo} deeds={deeds} />
        )}
        {!isEmpty && tab !== 'overview' && (
          <OtherTab
            tab={tab}
            data={data}
            isWaiting={isWaiting}
            route={route}
            months={months}
            version={version}
            deeds={deeds}
            onUndo={imports.undo}
            onReplace={onReplace}
          />
        )}
      </div>
    </Page>
  );
}

/** Transactions, Budgets or Investments, once the accounts and their currency are known. */
function OtherTab({
  tab,
  data,
  isWaiting,
  route,
  months,
  version,
  deeds,
  onUndo,
  onReplace,
}: {
  tab: MoneyTab;
  data: Answer | undefined;
  isWaiting: boolean;
  route: MoneyRoute;
  months: ReactNode;
  version: number;
  deeds: AccountDeeds;
  onUndo: Imports['undo'];
  onReplace: (route: MoneyRoute) => void;
}): ReactNode {
  if (!data?.overview) return isWaiting && <Loading text="Loading your money…" />;
  const o = data.overview;
  if (tab === 'budgets')
    return <MoneyBudgets o={o} usual={data.usual} isWaiting={isWaiting} months={months} deeds={deeds} />;
  if (tab === 'investments') return <MoneyInvestments o={o} invested={data.invested} deeds={deeds} />;
  return (
    <MoneyTransactions o={o} route={route} version={version} deeds={deeds} onUndo={onUndo} onReplace={onReplace} />
  );
}

/** The day it is, looked at each minute and when the window comes back: a page left open goes on over midnight. */
function useToday(now: () => number): string {
  const [today, setToday] = useState(() => localDay(now()));
  const look = useCallback(() => setToday(localDay(now())), [now]);
  useBackInView(look);
  useEffect(() => {
    const timer = setInterval(look, 60_000);
    return () => clearInterval(timer);
  }, [look]);
  return today;
}

/** What the engine said, with the day it was asked. */
type Answer = Omit<MoneyReply, 'overview'> & { overview: Shown | null };

/**
 * The page's figures for a month, which every tab reads. They are asked for again when the window or the connection is
 * back, and by `changed` after each change; `version` counts those, for a tab that reads more than the figures.
 */
function useFigures({
  request,
  connection,
  month,
  today,
}: Pick<MoneyPageProps, 'request' | 'connection'> & { month: string; today: string }) {
  const { data, error, loading, reload } = useLoad(async (): Promise<Answer> => {
    const reply = await request('money.overview', month === monthOf(today) ? {} : { month });
    return { ...reply, overview: reply.overview && { ...reply.overview, today } };
  }, [request, month, today]);
  const [version, setVersion] = useState(0);
  const changed = useCallback(() => {
    reload();
    setVersion((n) => n + 1);
  }, [reload]);
  useBackOnline(connection, changed);
  useBackInView(changed);
  const isAnswered = data && (data.overview === null || data.overview.month === month);
  // Another month's figures stay in place while this one's are on their way, and go when they can't be had.
  const isWaiting = !isAnswered && error === undefined;
  return {
    data: isAnswered || isWaiting ? data : undefined,
    isWaiting,
    error,
    isLoading: loading === true,
    version,
    changed,
  };
}

/** Takes files dropped anywhere on the page. A folder is left to the app, which opens a conversation in one. */
function useFileDrop(onFiles: (files: File[]) => void) {
  const [isOver, setOver] = useState(false);
  return {
    isOver,
    /** Takes files alone, and keeps them from the window, which would hand them to a message box (filedrop.ts). */
    onDragOver: (e: DragEvent) => {
      if (!carriesFiles(e.dataTransfer)) return;
      e.preventDefault();
      setOver(true);
    },
    onDragLeave: () => setOver(false),
    onDrop: (e: DragEvent) => {
      if (!carriesFiles(e.dataTransfer)) return;
      setOver(false);
      if ([...e.dataTransfer.items].some((item) => item.kind === 'file' && isFolder(item))) return;
      e.preventDefault();
      onFiles([...e.dataTransfer.files]);
    },
  };
}

function MonthPicker({ month, last, onShow }: { month: string; last: string; onShow: (month: string) => void }) {
  return (
    // biome-ignore lint/a11y/useSemanticElements: a fieldset brings a form's frame and legend to two buttons.
    <div className="money-month" role="group" aria-label="Month">
      <IconButton
        variant="ghost"
        label="Earlier month"
        icon={<Icon icon={NavArrowLeft} />}
        onClick={() => onShow(addMonths(month, -1))}
      />
      <span className="money-month-name" aria-live="polite">
        {monthTitle(month)}
      </span>
      <IconButton
        variant="ghost"
        label="Later month"
        icon={<Icon icon={NavArrowRight} />}
        isDisabled={month >= last}
        onClick={() => onShow(addMonths(month, 1))}
      />
    </div>
  );
}

/** The page before there is an account: drop a statement, choose one, or add an account by hand. */
function NoAccounts({
  deeds,
  isOver,
  onPick,
}: {
  deeds: AccountDeeds;
  /** Files are being dragged over the page. */
  isOver: boolean;
  onPick: () => void;
}): ReactNode {
  const [isAdding, setAdding] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const invite = useRef<HTMLElement>(null);
  // The first account brings the widgets in this page's place.
  useFocusAfter(invite, addAccountButton);
  return (
    <section
      ref={invite}
      className="money-invite"
      aria-labelledby="money-invite-title"
      data-over={isOver ? '' : undefined}
    >
      <h2 id="money-invite-title" className="money-invite-title">
        Drop a bank statement here
      </h2>
      <p className="money-invite-words">
        CSV, OFX or QFX, the file your bank lets you download. It stays on this Mac, and you see what is in it before
        anything is added.
      </p>
      {isAdding ? (
        <NewAccountForm deeds={deeds} opener={button} onClose={() => setAdding(false)} />
      ) : (
        <div className="row-actions">
          <Button variant="primary" label="Choose a file" data-import="" onClick={onPick} />
          <Button ref={button} data-add-account="" label="Add an account by hand" onClick={() => setAdding(true)} />
        </div>
      )}
    </section>
  );
}

// ── the widgets ─────────────────────────────────────────────────────────────

/**
 * The widgets' order and widths. A change shows at once and is saved after the ones before it; when a save fails, the
 * widgets go back to what was saved last. Once the owner has changed something here, answers about the figures no
 * longer decide the layout: one that was on its way could bring an older one back.
 */
function useLayout(request: Request, stored: WidgetPlace[] | undefined) {
  const [own, setOwn] = useState<WidgetPlace[]>();
  const [error, setError] = useState<string>();
  const saved = useRef<WidgetPlace[]>(undefined);
  const wanted = useRef<WidgetPlace[]>(undefined);
  const isSaving = useRef(false);

  const save = async () => {
    if (isSaving.current) return;
    isSaving.current = true;
    try {
      while (wanted.current) {
        const layout = wanted.current;
        wanted.current = undefined;
        saved.current = (await request('money.layout', { layout })).layout;
      }
    } catch (e) {
      wanted.current = undefined;
      setOwn(saved.current);
      setError(`The widgets are back as they were, since the change couldn’t be saved. ${(e as Error).message}`);
    } finally {
      isSaving.current = false;
    }
  };
  const change = (layout: WidgetPlace[]) => {
    saved.current ??= stored;
    wanted.current = layout;
    setOwn(layout);
    setError(undefined);
    void save();
  };
  return { layout: own ?? stored, change, error, dismiss: () => setError(undefined) };
}

/** The buttons of a widget in edit mode that can take the focus after something moved. */
type EditPart = 'earlier' | 'later' | 'add';

/** Gives the focus to a widget's button once the page shows the change: a moved element loses it in the browser. */
function useFocusOn() {
  const next = useRef<{ id: WidgetId; parts: EditPart[] }>(undefined);
  const root = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const to = next.current;
    if (!to) return;
    next.current = undefined;
    const buttons = to.parts.map((part) => root.current?.querySelector<HTMLElement>(`[data-edit="${part} ${to.id}"]`));
    buttons.find((b) => b && b.getAttribute('aria-disabled') !== 'true')?.focus();
  });
  const focusOn = (id: WidgetId, ...parts: EditPart[]) => {
    next.current = { id, parts };
  };
  return { root, focusOn };
}

/** The overview's controls and its widgets, which can be arranged. */
function Board({
  data,
  isWaiting,
  controls,
  layout: { layout, change, error, dismiss },
  onGo,
  deeds,
}: {
  data: Answer | undefined;
  /** The month's figures are on their way; `data` may still be another month's. */
  isWaiting: boolean;
  controls: ReactNode;
  /** Held by the page, so that it outlasts a look at another tab. */
  layout: ReturnType<typeof useLayout>;
  onGo: (route: MoneyRoute) => void;
  deeds: AccountDeeds;
}): ReactNode {
  const { root, focusOn } = useFocusOn();
  const columns = gridColumns(useWidth(root));
  const [isEditing, setEditing] = useState(false);
  const [note, setNote] = useState({ text: '', nth: 0 });
  const [range, setRange] = useState<NetWorthRange>('1Y');
  const [tables, setTables] = useState<ReadonlySet<WidgetId>>(new Set());
  const [dragged, setDragged] = useState<WidgetId>();
  const editButton = useRef<HTMLButtonElement>(null);

  const say = (text: string) => setNote((last) => ({ text, nth: last.nth + 1 }));
  const place = (next: WidgetPlace[], id: WidgetId) => {
    if (next === layout) return;
    change(next);
    say(`${WIDGET_NAMES[id]} is now ${next.findIndex((w) => w.id === id) + 1} of ${next.length}.`);
  };
  const toggleTable = (id: WidgetId) =>
    setTables((shown) => new Set(shown.has(id) ? [...shown].filter((other) => other !== id) : [...shown, id]));

  const overview = data?.overview;
  const editing = (at: number, { id, columns: wide }: WidgetPlace, all: WidgetPlace[]): Editing => ({
    isFirst: at === 0,
    isLast: at === all.length - 1,
    columns: wide,
    canSize: columns > 1,
    isDragged: dragged === id,
    onMove: (by) => {
      focusOn(id, ...(by < 0 ? (['earlier', 'later'] as const) : (['later', 'earlier'] as const)));
      place(movedWidget(all, id, by), id);
    },
    onSize: (to) => {
      change(all.map((w) => (w.id === id ? { id, columns: to } : w)));
      say(`${WIDGET_NAMES[id]} is ${to === 1 ? '1 column' : `${to} columns`} wide.`);
    },
    onRemove: () => {
      focusOn(id, 'add');
      change(all.filter((w) => w.id !== id));
      say(`${WIDGET_NAMES[id]} is removed. You can add it back.`);
    },
    onDrag: (isOn) => setDragged(isOn ? id : undefined),
    canDrop: dragged !== undefined && dragged !== id,
    onDrop: () => {
      if (dragged) place(droppedWidget(all, dragged, id), dragged);
      setDragged(undefined);
    },
  });
  const add = (widget: WidgetPlace) => {
    if (!layout) return;
    focusOn(widget.id, 'earlier', 'later');
    change([...layout, widget]);
    say(`${WIDGET_NAMES[widget.id]} is added at the end.`);
  };

  return (
    <div ref={root} className="money-board" data-columns={columns} data-editing={isEditing ? '' : undefined}>
      <div className="money-controls">
        {controls}
        <Button
          ref={editButton}
          variant={isEditing ? 'primary' : 'secondary'}
          label={isEditing ? 'Done' : 'Edit widgets'}
          onClick={() => setEditing(!isEditing)}
          isDisabled={!overview}
        />
      </div>
      <ErrorLine text={error} onDismiss={dismiss} next={() => editButton.current} />
      <p className="sr-only" role="status">
        <span key={note.nth}>{note.text}</span>
      </p>
      {!overview && isWaiting && <Loading text="Loading your money…" />}
      {overview && layout && (
        <>
          {isEditing && <RemovedWidgets removed={removedWidgets(layout)} onAdd={add} />}
          {layout.length === 0 && !isEditing && (
            <p className="money-empty">There are no widgets on this page. Add some with Edit widgets.</p>
          )}
          <div className="money-grid" aria-busy={isWaiting}>
            {layout.map((widget, at) => (
              <Widget
                key={widget.id}
                id={widget.id}
                columns={widget.columns}
                editing={isEditing ? editing(at, widget, layout) : undefined}
                isTable={tables.has(widget.id)}
                onTable={() => toggleTable(widget.id)}
                about={{ o: overview, usual: data.usual, range, onRange: setRange, onGo, deeds }}
              />
            ))}
          </div>
        </>
      )}
    </div>
  );
}

/** The widgets that are off the page, each a button that adds it at the end. */
function RemovedWidgets({ removed, onAdd }: { removed: WidgetPlace[]; onAdd: (widget: WidgetPlace) => void }) {
  return (
    <section className="money-widget money-removed" aria-label="Add a widget">
      <h2 className="money-widget-name">Add a widget</h2>
      {removed.length === 0 && <p className="money-note">All of them are on the page.</p>}
      <div className="row-actions">
        {removed.map((widget) => (
          <Button
            key={widget.id}
            size="sm"
            data-edit={`add ${widget.id}`}
            label={`Add ${WIDGET_NAMES[widget.id]}`}
            onClick={() => onAdd(widget)}
          />
        ))}
      </div>
    </section>
  );
}

/** What edit mode can do with one widget. */
interface Editing {
  isFirst: boolean;
  isLast: boolean;
  columns: WidgetPlace['columns'];
  /** There is more than one column, so a width changes something. */
  canSize: boolean;
  isDragged: boolean;
  onMove: (by: -1 | 1) => void;
  onSize: (columns: WidgetPlace['columns']) => void;
  onRemove: () => void;
  onDrag: (isOn: boolean) => void;
  /** Another widget is being dragged, and can be dropped on this one. */
  canDrop: boolean;
  onDrop: () => void;
}

const SIZES: { key: '1' | '2' | '4'; label: string; said: string }[] = [
  { key: '1', label: '1 wide', said: '1 column wide' },
  { key: '2', label: '2 wide', said: '2 columns wide' },
  { key: '4', label: '4 wide', said: '4 columns wide' },
];

/** Move, Remove and the width, over a widget in edit mode. The widget can be dragged too. */
function EditBar({ id, editing }: { id: WidgetId; editing: Editing }): ReactNode {
  const name = WIDGET_NAMES[id];
  return (
    <div className="money-edit">
      <IconButton
        size="sm"
        variant="ghost"
        data-edit={`earlier ${id}`}
        label={`Move ${name} earlier`}
        icon={<Icon icon={NavArrowLeft} />}
        isDisabled={editing.isFirst}
        onClick={() => editing.onMove(-1)}
      />
      <IconButton
        size="sm"
        variant="ghost"
        data-edit={`later ${id}`}
        label={`Move ${name} later`}
        icon={<Icon icon={NavArrowRight} />}
        isDisabled={editing.isLast}
        onClick={() => editing.onMove(1)}
      />
      <Button size="sm" variant="ghost" label="Remove" aria-label={`Remove ${name}`} onClick={editing.onRemove} />
      {editing.canSize && (
        <FinanceTabs
          label={`Width of ${name}`}
          tabs={SIZES}
          chosen={`${editing.columns}`}
          onChoose={(size) => editing.onSize(Number(size) as WidgetPlace['columns'])}
        />
      )}
    </div>
  );
}

function Widget({
  id,
  columns,
  editing,
  isTable,
  onTable,
  about,
}: {
  id: WidgetId;
  columns: WidgetPlace['columns'];
  editing?: Editing;
  isTable: boolean;
  onTable: () => void;
  about: WidgetProps;
}): ReactNode {
  const title = useId();
  const table = widgetTable(id, about.o, about.range);
  const showsTable = isTable && table !== undefined;
  const dragging = editing && {
    draggable: true,
    onDragStart: (e: DragEvent) => {
      e.dataTransfer.effectAllowed = 'move';
      // Without some data Safari and older Chromium start no drag. A type of its own drops nowhere else.
      e.dataTransfer.setData('application/x-quail-widget', id);
      editing.onDrag(true);
    },
    onDragEnd: () => editing.onDrag(false),
    onDragOver: (e: DragEvent) => {
      if (editing.canDrop) e.preventDefault();
    },
    onDrop: (e: DragEvent) => {
      if (!editing.canDrop) return;
      e.preventDefault();
      editing.onDrop();
    },
  };
  return (
    <section
      className="money-widget"
      data-widget={id}
      data-columns={columns}
      data-dragged={editing?.isDragged ? '' : undefined}
      aria-labelledby={title}
      {...dragging}
    >
      <div className="money-widget-head">
        <h2 id={title} className="money-widget-name">
          {WIDGET_NAMES[id]}
        </h2>
        {table && (
          <button
            type="button"
            className="money-table-button"
            aria-label={rowAction(showsTable ? 'Show as chart' : 'Show as table', WIDGET_NAMES[id])}
            onClick={onTable}
          >
            {showsTable ? 'Show as chart' : 'Show as table'}
          </button>
        )}
      </div>
      {editing && <EditBar id={id} editing={editing} />}
      {showsTable ? <FigureTable name={WIDGET_NAMES[id]} {...table} /> : <WidgetBody id={id} {...about} />}
    </section>
  );
}
