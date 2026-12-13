import { AlertDialog } from '@astryxdesign/core/AlertDialog';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { CheckboxInput } from '@astryxdesign/core/CheckboxInput';
import { Dialog, DialogHeader } from '@astryxdesign/core/Dialog';
import { DropdownMenu } from '@astryxdesign/core/DropdownMenu';
import { Icon } from '@astryxdesign/core/Icon';
import { IconButton } from '@astryxdesign/core/IconButton';
import { Selector } from '@astryxdesign/core/Selector';
import { Text } from '@astryxdesign/core/Text';
import { TextInput } from '@astryxdesign/core/TextInput';
import { ToggleButton } from '@astryxdesign/core/ToggleButton';
import { Ellipsis, Eye, MessageSquare, Pencil, Trash2 } from 'lucide-react';
import { type ReactNode, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  confirmText,
  type DayGroup,
  type DeleteOutcome,
  dayGroups,
  dayLabel,
  deleteEach,
  deleteReport,
  findSessions,
  inspectSession,
  isFiltered,
  keepShown,
  modeChoices,
  NO_FILTER,
  projectChoices,
  SESSIONS_LIMIT,
  type SessionFilter,
  type SessionGlance,
  type SessionRow,
  type ShownSession,
  selectAllState,
  selectionLine,
  sessionName,
  shownSessions,
  timeOfDay,
  toggleMode,
  toggleSelected,
} from '../sessions';
import {
  ErrorLine,
  folderName,
  LoadError,
  Loading,
  Page,
  type Request,
  saveAndClose,
  useLoad,
  usePending,
} from './page';

export interface SessionActions {
  rename: (id: string, title: string) => Promise<void>;
}

/**
 * Rename for the sessions page. A failure shows the engine's sentence on the page and still rejects, so the row that
 * asked keeps its form open instead of losing what the owner typed. Deleting goes through deleteEach, one or many.
 */
export function sessionActions(
  request: Request,
  reload: () => void,
  setError: (error: string | undefined) => void,
): SessionActions {
  const report = (e: Error) => {
    setError(e.message);
    throw e;
  };
  return {
    rename: (sessionId, title) => request('sessions.rename', { sessionId, title }).then(reload, report),
  };
}

/**
 * The search box, then the chips that narrow the list: one per mode the conversations are in, and the projects when
 * they are in more than one folder. The box filters the loaded rows as it is typed in and asks the engine to search
 * the messages too (shownSessions has the rule). Clear filters releases the chips and the project, not the box.
 */
export function SessionFilters({
  rows,
  query,
  filter,
  onQuery,
  onFilter,
}: {
  /** The loaded conversations, before any filter: what there is to choose among. */
  rows: SessionRow[];
  query: string;
  filter: SessionFilter;
  onQuery: (query: string) => void;
  onFilter: (filter: SessionFilter) => void;
}): ReactNode {
  const modes = modeChoices(rows, filter.modes);
  const projects = projectChoices(rows);
  return (
    <>
      <div className="field-row">
        <TextInput type="search" label="Search conversations" value={query} onChange={onQuery} />
      </div>
      {(modes.length > 0 || projects.length > 0) && (
        // biome-ignore lint/a11y/useSemanticElements: a fieldset would draw a frame round three chips.
        <div className="session-filters" role="group" aria-label="Filter conversations">
          {modes.map((mode) => (
            <ToggleButton
              key={mode.value}
              size="sm"
              label={mode.label}
              isPressed={filter.modes.includes(mode.value)}
              onPressedChange={() => onFilter(toggleMode(filter, mode.value))}
            />
          ))}
          {projects.length > 0 && (
            <Selector
              label="Project"
              isLabelHidden
              size="sm"
              variant="ghost"
              value={filter.project}
              onChange={(project) => onFilter({ ...filter, project: project ?? '' })}
              options={projects}
            />
          )}
          {isFiltered(filter) && (
            <Button variant="ghost" size="sm" label="Clear filters" onClick={() => onFilter(NO_FILTER)} />
          )}
        </div>
      )}
    </>
  );
}

/**
 * The row above the list: Select all (of what is shown), the count, and Delete selected, which asks once. While a
 * delete runs the button counts through it and can't be pressed again.
 */
export function SelectionBar({
  selected,
  shown,
  loaded,
  state,
  deleting,
  onSelectAll,
  onDelete,
}: {
  selected: number;
  shown: number;
  loaded: number;
  state: boolean | 'indeterminate';
  /** A delete in progress: how many of how many are done. */
  deleting?: { done: number; total: number };
  onSelectAll: (checked: boolean) => void;
  onDelete: () => void;
}): ReactNode {
  return (
    // biome-ignore lint/a11y/useSemanticElements: a fieldset would draw a frame round the row.
    <div className="session-select" role="group" aria-label="Selection">
      <CheckboxInput label="Select all" size="sm" value={state} isDisabled={shown === 0} onChange={onSelectAll} />
      <span className="session-count" aria-live="polite">
        {selectionLine(selected, shown, loaded)}
      </span>
      <Button
        // Red only once it would delete something; until then it is one more quiet control in the row.
        variant={selected > 0 ? 'destructive' : 'ghost'}
        className="session-delete"
        size="sm"
        icon={<Icon icon={Trash2} />}
        label={
          deleting ? `Deleting ${Math.min(deleting.done + 1, deleting.total)} of ${deleting.total}…` : 'Delete selected'
        }
        isDisabled={selected === 0 || deleting !== undefined}
        onClick={onDelete}
      />
    </div>
  );
}

/**
 * One saved conversation as a list row: its checkbox and number, the title (which opens it), the sentence about it,
 * where and when, then a three-dot menu (Rename, Continue conversation, Quick inspect) and the trash can. The row is
 * quail's own <li>, not Astryx's ListItem, whose slots are spans and cannot hold a checkbox field. Renaming opens its
 * form in a second list item under the row.
 */
export function SessionItem({
  session,
  number,
  selected,
  actions,
  onSelect,
  onDelete,
  onInspect,
  startRenaming = false,
}: {
  session: ShownSession;
  /** Its place in the list as shown; 1 is the newest. */
  number: number;
  selected: boolean;
  actions: SessionActions;
  /** The checkbox changed; `range` when Shift was held, to take every row since the last one touched. */
  onSelect: (checked: boolean, range: boolean) => void;
  onDelete: () => void;
  onInspect: () => void;
  /** Lets a static render begin with the rename form open. */
  startRenaming?: boolean;
}) {
  const [renaming, setRenaming] = useState(startRenaming);
  const [title, setTitle] = useState(session.title ?? '');
  const [saving, runSave] = usePending();
  // A checkbox's change event does not say whether Shift was held; the press before it does.
  const shift = useRef(false);
  const name = sessionName(session);
  return (
    <>
      <li className="session-row" data-selected={selected || undefined}>
        <div
          className="session-lead"
          onPointerDownCapture={(e) => {
            shift.current = e.shiftKey;
          }}
          onKeyDownCapture={(e) => {
            shift.current = e.shiftKey;
          }}
        >
          <CheckboxInput
            label={`Select ${name}`}
            isLabelHidden
            size="sm"
            value={selected}
            onChange={(checked) => onSelect(checked, shift.current)}
          />
          <span className="session-number">{number}</span>
        </div>
        <div className="session-text">
          <a className="row-title" href={`/c/${session.id}`}>
            {name}
          </a>
          {session.description && <span className="session-description">{session.description}</span>}
          <span className="session-meta">
            {session.mode} in {folderName(session.cwd)}, {timeOfDay(session.updated)}
            {session.inMessages && '. Found in its messages.'}
          </span>
        </div>
        <div className="row-actions session-actions">
          <DropdownMenu
            placement="below"
            alignment="end"
            items={[
              {
                id: 'rename',
                label: 'Rename',
                icon: Pencil,
                onClick: () => {
                  setTitle(session.title ?? '');
                  setRenaming(true);
                },
              },
              { id: 'continue', label: 'Continue conversation', icon: MessageSquare, href: `/c/${session.id}` },
              { id: 'inspect', label: 'Quick inspect', icon: Eye, onClick: onInspect },
            ]}
            renderTrigger={(trigger) => (
              <IconButton
                variant="ghost"
                size="sm"
                label={`More for ${name}`}
                icon={<Icon icon={Ellipsis} />}
                {...trigger}
              />
            )}
          />
          <IconButton
            variant="ghost"
            size="sm"
            label={`Delete ${name}`}
            icon={<Icon icon={Trash2} />}
            onClick={onDelete}
          />
        </div>
      </li>
      {renaming && (
        <li className="fact-more">
          <form
            className="inline-form"
            onSubmit={(e) => {
              e.preventDefault();
              if (!title.trim()) return;
              // A failure is on the page's error line already; the form stays open with the title.
              saveAndClose(
                runSave,
                () => actions.rename(session.id, title.trim()),
                () => setRenaming(false),
              ).catch(() => {});
            }}
          >
            {/* Rename was chosen from the menu, so typing the new title is next. */}
            <TextInput label="Title" value={title} onChange={setTitle} hasAutoFocus />
            <Button type="submit" variant="primary" label={saving ? 'Saving…' : 'Save'} isDisabled={saving} />
            <Button variant="ghost" label="Cancel" onClick={() => setRenaming(false)} />
          </form>
        </li>
      )}
    </>
  );
}

/**
 * The saved conversations under a heading for each day they were last active, numbered through the list. An empty
 * list says how to start one, or, under a search or a filter, that nothing matched.
 */
export function SessionList({
  groups,
  selected,
  actions,
  query = '',
  filter = NO_FILTER,
  onSelect,
  onDelete,
  onInspect,
}: {
  groups: DayGroup[];
  selected: ReadonlySet<string>;
  actions: SessionActions;
  query?: string;
  filter?: SessionFilter;
  onSelect: (id: string, checked: boolean, range: boolean) => void;
  onDelete: (session: ShownSession) => void;
  onInspect: (session: ShownSession) => void;
}): ReactNode {
  const id = useId();
  if (!groups.length) return <NoSessions query={query.trim()} filtered={isFiltered(filter)} />;
  return (
    <div className="session-days">
      {groups.map((group) => (
        <section key={group.key}>
          <h2 className="session-day" id={`${id}-${group.key}`}>
            {group.label}
          </h2>
          <ul className="session-list" aria-labelledby={`${id}-${group.key}`}>
            {group.rows.map(({ number, session }) => (
              <SessionItem
                key={session.id}
                session={session}
                number={number}
                selected={selected.has(session.id)}
                actions={actions}
                onSelect={(checked, range) => onSelect(session.id, checked, range)}
                onDelete={() => onDelete(session)}
                onInspect={() => onInspect(session)}
              />
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}

/**
 * The line in place of the list when it has no rows: how to start a conversation, or what found nothing. The way
 * back from a filter is Clear filters, in the row of chips just above.
 */
function NoSessions({ query, filtered }: { query: string; filtered: boolean }) {
  if (!query && !filtered) return <Text type="supporting">No conversations yet. Start one from New.</Text>;
  return (
    <Text type="supporting">
      {query
        ? `No conversations match “${query}”${filtered ? ' with these filters' : ''}.`
        : 'No conversations match these filters.'}
    </Text>
  );
}

/**
 * Quick inspect's contents: the sentence about the conversation, its facts, and where it starts and where it stands,
 * with a way to carry on. Nothing here changes the conversation.
 */
export function SessionGlanceView({ glance, now }: { glance: SessionGlance; now: number }): ReactNode {
  const { session, messages, first, last } = glance;
  const when = (ms: number) => `${dayLabel(ms, now)}, ${timeOfDay(ms)}`;
  // A conversation of one message has it as both its first and its last: show it once.
  const showsLast = last !== undefined && !(last.role === 'user' && last.text === first);
  return (
    <div className="session-glance">
      {session.description && <p className="session-glance-about">{session.description}</p>}
      <dl className="session-facts">
        <dt>Mode</dt>
        <dd>{session.mode}</dd>
        <dt>Model</dt>
        <dd>{session.model}</dd>
        <dt>Project</dt>
        <dd title={session.cwd}>{folderName(session.cwd)}</dd>
        <dt>Messages</dt>
        <dd>{messages}</dd>
        <dt>Last active</dt>
        <dd>{when(session.updated)}</dd>
        <dt>Started</dt>
        <dd>{when(session.created)}</dd>
      </dl>
      {first !== undefined && (
        <section>
          <h3 className="session-quote-title">First message</h3>
          <p className="session-quote">{first}</p>
        </section>
      )}
      {showsLast && (
        <section>
          <h3 className="session-quote-title">Last message, from {last.role === 'assistant' ? 'quail' : 'you'}</h3>
          <p className="session-quote">{last.text}</p>
        </section>
      )}
      {messages === 0 && <Text type="supporting">This conversation has no messages to read yet.</Text>}
      <div className="session-glance-actions">
        <Button variant="primary" label="Continue conversation" href={`/c/${session.id}`} />
      </div>
    </div>
  );
}

/** Quick inspect: a read-only dialog about one conversation. Its contents load when it opens. */
function SessionInspect({
  request,
  session,
  onClose,
}: {
  request: Request;
  session: ShownSession | undefined;
  onClose: () => void;
}) {
  const onOpenChange = (isOpen: boolean) => {
    if (!isOpen) onClose();
  };
  // The heading keeps the conversation's name while the dialog closes, after `session` is cleared.
  const name = useRef('');
  if (session) name.current = sessionName(session);
  return (
    <Dialog isOpen={session !== undefined} onOpenChange={onOpenChange} width={560}>
      <DialogHeader
        title={<span className="session-glance-title">{name.current}</span>}
        subtitle="Quick inspect"
        onOpenChange={onOpenChange}
      />
      {session && <SessionGlancePanel request={request} sessionId={session.id} />}
    </Dialog>
  );
}

function SessionGlancePanel({ request, sessionId }: { request: Request; sessionId: string }) {
  const glance = useLoad(() => inspectSession(request, sessionId), [sessionId]);
  if (glance.data) return <SessionGlanceView glance={glance.data} now={Date.now()} />;
  return (
    <div className="session-glance">
      <LoadError what="this conversation" error={glance.error} onRetry={glance.reload} />
      {!glance.error && <Loading text="Loading the conversation…" />}
    </div>
  );
}

/** What a delete did, in the line deleteReport writes: quiet when all went, an alert when none did. */
function DeleteResult({ outcome, onDismiss }: { outcome?: DeleteOutcome; onDismiss: () => void }) {
  if (!outcome) return null;
  const failed = outcome.failed.length > 0;
  return (
    <Banner
      status={failed ? (outcome.deleted.length ? 'warning' : 'error') : 'success'}
      title={deleteReport(outcome)}
      role={failed ? 'alert' : 'status'}
      collapsible={false}
      endContent={<Button variant="ghost" size="sm" label="Dismiss" onClick={onDismiss} />}
    />
  );
}

/**
 * The Conversations page: the search box and filters, the selection row, then the list by day. Opening a row resumes
 * it (the conversation page attaches or reopens). The query comes from the address (?q=) and goes back to it through
 * onQuery, so a refresh or Back keeps the search. The engine decides what may be deleted (a conversation that is
 * open may not): each delete is its own request, and the page says how many went and why the rest did not.
 */
export function SessionsPage({
  request,
  query,
  onQuery,
  onChanged = () => {},
}: {
  request: Request;
  query: string;
  onQuery: (query: string) => void;
  /** A conversation was renamed or deleted here: the sidebar's Recent list reads the saved ones again. */
  onChanged?: () => void;
}): ReactNode {
  const [error, setError] = useState<string>();
  const [filter, setFilter] = useState(NO_FILTER);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  // The row whose checkbox was touched last: where a Shift-click's range starts.
  const anchor = useRef<string>(undefined);
  const [asking, setAsking] = useState<ShownSession[]>();
  const [deleting, setDeleting] = useState<{ done: number; total: number }>();
  const [outcome, setOutcome] = useState<DeleteOutcome>();
  const [inspecting, setInspecting] = useState<ShownSession>();

  const text = query.trim();
  const loaded = useLoad(() => findSessions(request, ''), []);
  // The engine's search of every conversation's messages; kept with its text, so an answer for an earlier one is not shown.
  const search = useLoad(async () => (text ? { text, rows: await findSessions(request, text) } : undefined), [text]);
  const reload = () => {
    loaded.reload();
    search.reload();
    onChanged();
  };
  const actions = sessionActions(request, reload, setError);

  const hits = search.data?.text === text ? search.data.rows : undefined;
  const shown = useMemo(
    () => shownSessions({ loaded: loaded.data ?? [], hits, text, filter }),
    [loaded.data, hits, text, filter],
  );
  const order = useMemo(() => shown.map((s) => s.id), [shown]);
  const selection = useMemo(() => keepShown(selected, order), [selected, order]);
  // A row a filter has hidden leaves the selection for good; it does not come back selected when the filter is cleared.
  useEffect(() => {
    if (selection !== selected) setSelected(selection);
  }, [selection, selected]);

  const select = (id: string, checked: boolean, range: boolean) => {
    setSelected(toggleSelected(selection, order, id, { checked, range, anchor: anchor.current }));
    anchor.current = id;
  };

  const remove = async (rows: ShownSession[]) => {
    setAsking(undefined);
    setError(undefined);
    setOutcome(undefined);
    setDeleting({ done: 0, total: rows.length });
    const result = await deleteEach(
      request,
      rows.map((s) => s.id),
      (done) => setDeleting({ done, total: rows.length }),
    );
    setDeleting(undefined);
    setOutcome(result);
    reload();
  };

  // The question stays worded while its dialog closes, after `asking` is cleared.
  const asked = useRef<ReturnType<typeof confirmText>>(undefined);
  if (asking) asked.current = confirmText(asking);
  const confirm = asked.current;
  return (
    <Page title="Conversations" width="wide">
      <SessionFilters rows={loaded.data ?? []} query={query} filter={filter} onQuery={onQuery} onFilter={setFilter} />
      <ErrorLine text={error} onDismiss={() => setError(undefined)} />
      <LoadError what="conversations" error={loaded.error} onRetry={loaded.reload} />
      <LoadError what="the search of your messages" error={text ? search.error : undefined} onRetry={search.reload} />
      <DeleteResult outcome={outcome} onDismiss={() => setOutcome(undefined)} />
      {loaded.data ? (
        <>
          {loaded.data.length > 0 && (
            <SelectionBar
              selected={selection.size}
              shown={shown.length}
              loaded={loaded.data.length}
              state={selectAllState(selection, order)}
              deleting={deleting}
              onSelectAll={(checked) => setSelected(checked ? new Set(order) : new Set())}
              onDelete={() => setAsking(shown.filter((s) => selection.has(s.id)))}
            />
          )}
          <SessionList
            groups={dayGroups(shown, Date.now())}
            selected={selection}
            actions={actions}
            query={query}
            filter={filter}
            onSelect={select}
            onDelete={(session) => setAsking([session])}
            onInspect={setInspecting}
          />
          {loaded.data.length >= SESSIONS_LIMIT && !text && (
            <Text type="supporting">
              These are the newest {SESSIONS_LIMIT} conversations. Search to find an older one.
            </Text>
          )}
        </>
      ) : (
        !loaded.error && <Loading text="Loading conversations…" />
      )}
      <AlertDialog
        isOpen={asking !== undefined}
        onOpenChange={(isOpen) => {
          if (!isOpen) setAsking(undefined);
        }}
        title={confirm?.title ?? ''}
        description={confirm?.description ?? ''}
        cancelLabel={confirm?.cancel}
        actionLabel="Delete"
        actionVariant="destructive"
        onAction={() => {
          if (asking && !deleting) void remove(asking);
        }}
      />
      <SessionInspect request={request} session={inspecting} onClose={() => setInspecting(undefined)} />
    </Page>
  );
}
