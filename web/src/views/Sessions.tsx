import { AlertDialog } from '@astryxdesign/core/AlertDialog';
import { useAppShellMobile } from '@astryxdesign/core/AppShell';
import { Button } from '@astryxdesign/core/Button';
import { CheckboxInput } from '@astryxdesign/core/CheckboxInput';
import { Dialog, DialogHeader } from '@astryxdesign/core/Dialog';
import type { DropdownMenuOption } from '@astryxdesign/core/DropdownMenu';
import { Icon } from '@astryxdesign/core/Icon';
import { IconButton } from '@astryxdesign/core/IconButton';
import { Selector } from '@astryxdesign/core/Selector';
import { Text } from '@astryxdesign/core/Text';
import { TextInput } from '@astryxdesign/core/TextInput';

import {
  Fragment,
  memo,
  type ReactNode,
  type Ref,
  type RefObject,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';
import { type DesktopBridge, desktopBridge } from '../desktop';
import type { Next } from '../focus';
import { AppWindow, ChatBubble, ChatPlusIn, EditPencil, Eye, Folder, Pin, PinSlash, Trash, Xmark } from '../icons';
import type { Activities } from '../live';
import { type SavedStore, savedRows, useSaved } from '../saved';
import {
  allModes,
  conversationPool,
  countLine,
  type DeleteOutcome,
  dayLabel,
  deleteReport,
  findDefaultFolders,
  type GroupBy,
  type GroupSays,
  inspectSession,
  isFiltered,
  keepShown,
  type ListGroup,
  listGroups,
  markedParts,
  modeChoices,
  modeLabel,
  NO_FILTER,
  onlyNewest,
  pageState,
  pinMoved,
  previewedRow,
  previewFits,
  previewKey,
  projectChoices,
  readGroupBy,
  renameBlurCancels,
  rowMeta,
  SESSIONS_LIMIT,
  type SearchAnswer,
  type SearchRunner,
  type SessionFilter,
  type SessionGlance,
  type SessionRow,
  type ShownSession,
  searchRunner,
  searchWords,
  selectAllState,
  selectionLine,
  sessionName,
  shownSessions,
  stepPreview,
  timeOfDay,
  toggleMode,
  toggleSelected,
  without,
  writeGroupBy,
} from '../sessions';
import { browserStorage } from '../theme';
import { ActivityMark } from './ActivityMark';
import { useDeleteQuestion } from './deleteQuestion';
import { CountChip, SearchBox } from './Filters';
import { NothingYet } from './Nest';
import {
  Dismiss,
  ErrorLine,
  folderName,
  LoadError,
  Loading,
  onEscape,
  Page,
  type Request,
  RisingBanner,
  saveAndClose,
  useLoad,
  usePending,
} from './page';
import { RowMore, SteadyRows, useRowMenu } from './RowMenu';
import { type RenameKeeper, renameLostText, useKeptRename, useRenameKeeper } from './renames';

export interface SessionActions {
  rename: (id: string, title: string) => Promise<void>;
  /** Pins the conversation to the top of the list, or unpins it. */
  pin: (id: string, pinned: boolean) => Promise<void>;
}

/**
 * Rename and pin for the sessions page, through the saved-conversations store, which reads the list again once the
 * engine has the change. A rename that fails rejects, for the row that asked to keep its form open and say why beside
 * what the owner typed; a pin has no form, so its failure is on the page's error line. Deleting goes through the
 * store's remove, one or many.
 */
export function sessionActions(
  saved: Pick<SavedStore, 'rename' | 'pin'>,
  setError: (error: string | undefined) => void,
): SessionActions {
  return {
    rename: (sessionId, title) => saved.rename(sessionId, title),
    pin: (sessionId, pinned) =>
      saved.pin(sessionId, pinned).catch((e: Error) => {
        setError(e.message);
        throw e;
      }),
  };
}

/** The Group by selector's choices, each worded whole, so the closed selector reads "Group by day". */
const GROUP_BY_OPTIONS: { value: GroupBy; label: string }[] = [
  { value: 'day', label: 'Group by day' },
  { value: 'project', label: 'Group by project' },
];

/**
 * The search box, then the chips that narrow the list: All, pressed while no mode is, then one per mode the
 * conversations are in, each with its count, and the projects when they are in more than one folder. After them, and
 * outside their group since it narrows nothing, Group by (when the page passes onGroupBy). The box filters
 * the loaded rows as it is typed in and asks the engine to search the messages too (shownSessions has the rule); it
 * spans the list it filters. Clear filters releases the chips and the project, not the box, and is there whenever a
 * filter is on: after the last conversation of a project or a mode is deleted there are no choices left to draw, and
 * the list must not be left empty with no way back.
 */
export function SessionFilters({
  rows,
  elsewhere,
  query,
  filter,
  groupBy = 'day',
  searchRef,
  onQuery,
  onFilter,
  onGroupBy,
}: {
  /** The page's conversations before any filter or search (conversationPool): what there is to choose among. */
  rows: SessionRow[];
  /** While `rows` are all of the chosen project's, the ones of the other projects there are to choose. */
  elsewhere?: SessionRow[];
  query: string;
  filter: SessionFilter;
  groupBy?: GroupBy;
  /** The search box's input, for the page to put the keyboard in. */
  searchRef?: RefObject<HTMLInputElement | null>;
  onQuery: (query: string) => void;
  onFilter: (filter: SessionFilter) => void;
  onGroupBy?: (by: GroupBy) => void;
}): ReactNode {
  const modes = modeChoices(rows, filter.modes);
  const projects = projectChoices(elsewhere ?? rows, filter.project);
  const narrows = modes.length > 0 || projects.length > 0 || isFiltered(filter);
  const ownRef = useRef<HTMLInputElement>(null);
  return (
    <>
      <SearchBox
        label="Search conversations"
        placeholder="Search titles and messages"
        value={query}
        onChange={onQuery}
        inputRef={searchRef ?? ownRef}
      />
      {(narrows || onGroupBy) && (
        <div className="session-filters">
          {narrows && (
            <SessionFilterChips rows={rows} filter={filter} modes={modes} projects={projects} onFilter={onFilter} />
          )}
          {onGroupBy && (
            <Selector
              label="Group by"
              isLabelHidden
              size="sm"
              value={groupBy}
              onChange={(by) => onGroupBy(by === 'project' ? 'project' : 'day')}
              options={GROUP_BY_OPTIONS}
            />
          )}
        </div>
      )}
    </>
  );
}

/** The chips and the project selector, a group of their own that Clear filters releases. */
function SessionFilterChips({
  rows,
  filter,
  modes,
  projects,
  onFilter,
}: {
  rows: SessionRow[];
  filter: SessionFilter;
  modes: ReturnType<typeof modeChoices>;
  projects: ReturnType<typeof projectChoices>;
  onFilter: (filter: SessionFilter) => void;
}): ReactNode {
  return (
    // biome-ignore lint/a11y/useSemanticElements: a fieldset would draw a frame round three chips.
    <div className="session-filter-group" role="group" aria-label="Filter conversations">
      {modes.length > 0 && (
        // Pressed, it stays pressed: it is the absence of a mode, so pressing a mode is what lets it go.
        <CountChip
          label="All"
          count={rows.length}
          isPressed={filter.modes.length === 0}
          onPress={() => onFilter(allModes(filter))}
        />
      )}
      {modes.map((mode) => (
        <CountChip
          key={mode.value}
          label={mode.label}
          count={mode.count}
          isPressed={filter.modes.includes(mode.value)}
          onPress={() => onFilter(toggleMode(filter, mode.value))}
        />
      ))}
      {projects.length > 0 && (
        <Selector
          label="Project"
          isLabelHidden
          size="sm"
          value={filter.project}
          onChange={(project) => onFilter({ ...filter, project: project ?? '' })}
          options={projects}
        />
      )}
      {isFiltered(filter) && (
        <Button variant="ghost" size="sm" label="Clear filters" onClick={() => onFilter(NO_FILTER)} />
      )}
    </div>
  );
}

/**
 * The row above the list: Select all (of what is shown), how many are selected, and Delete selected, which asks once.
 * While a delete runs the line counts through it and the button can't be pressed again. On a phone the button reads
 * Delete, so the row stays on one line; its name is still Delete selected.
 */
export function SelectionBar({
  selected,
  shown,
  newest = false,
  state,
  deleting,
  narrow = false,
  onSelectAll,
  onDelete,
}: {
  selected: number;
  shown: number;
  /** The rows shown are all of a list that is only the newest of what is saved (selectionLine). */
  newest?: boolean;
  state: boolean | 'indeterminate';
  /** A delete in progress: how many of how many are done. */
  deleting?: { done: number; total: number };
  narrow?: boolean;
  onSelectAll: (checked: boolean) => void;
  onDelete: () => void;
}): ReactNode {
  return (
    // biome-ignore lint/a11y/useSemanticElements: a fieldset would draw a frame round the row.
    <div className="session-select" role="group" aria-label="Selection">
      <CheckboxInput label="Select all" size="sm" value={state} isDisabled={shown === 0} onChange={onSelectAll} />
      <span className="session-count" aria-live="polite">
        {selectionLine({ selected, shown, newest, deleting })}
      </span>
      <Button
        // Red only once it would delete something; until then it is one more quiet control in the row.
        variant={selected > 0 ? 'destructive' : 'ghost'}
        className="session-delete"
        size="sm"
        icon={<Icon icon={Trash} />}
        label="Delete selected"
        isDisabled={selected === 0 || deleting !== undefined}
        onClick={onDelete}
      >
        {narrow ? 'Delete' : undefined}
      </Button>
    </div>
  );
}

/**
 * A row's ⋯ menu: Rename, Pin to top (Unpin on a pinned one), Continue conversation, Preview, then Delete, last,
 * after a rule and in the error colour, away from the rows pressed every day. Delete asks the page, which asks the
 * owner first; it waits while a delete runs, so its question is never one whose Delete does nothing. The Quail app
 * adds Open in new window, and Reveal in Finder for a conversation whose folder is known. A new row action
 * goes in this list. The sidebar's Recent rows open the same menu, so it takes any row that has an id; a right-click
 * on a row opens it too, where the pointer is (useRowMenu).
 */
export function rowMenu<S extends { id: string; cwd?: string }>(
  session: S,
  o: {
    /** The conversation is pinned: the menu offers Unpin. */
    pinned: boolean;
    deleting: boolean;
    onRename: () => void;
    onInspect: (session: S) => void;
    onDelete: (session: S) => void;
    /** Pin (true) or unpin (false) the conversation. */
    onPin: (session: S, pinned: boolean) => void;
    /** The Quail app, when the page runs in it. */
    desktop?: Pick<DesktopBridge, 'openConversation' | 'reveal'>;
  },
): DropdownMenuOption[] {
  const { pinned, desktop } = o;
  const { id, cwd } = session;
  return [
    { id: 'rename', label: 'Rename', icon: EditPencil, onClick: o.onRename },
    {
      id: 'pin',
      label: pinned ? 'Unpin' : 'Pin to top',
      icon: pinned ? PinSlash : Pin,
      onClick: () => o.onPin(session, !pinned),
    },
    { id: 'continue', label: 'Continue conversation', icon: ChatBubble, href: `/c/${id}` },
    ...(desktop
      ? [{ id: 'window', label: 'Open in new window', icon: AppWindow, onClick: () => desktop.openConversation(id) }]
      : []),
    { id: 'inspect', label: 'Preview', icon: Eye, onClick: () => o.onInspect(session) },
    ...(desktop && cwd
      ? [{ id: 'reveal', label: 'Reveal in Finder', icon: Folder, onClick: () => desktop.reveal(cwd) }]
      : []),
    { type: 'divider' },
    {
      id: 'delete',
      label: 'Delete',
      icon: Trash,
      variant: 'destructive',
      isDisabled: o.deleting,
      onClick: () => o.onDelete(session),
    },
  ];
}

/** No default folders: until they are known, every row names its folder. */
const NO_FOLDERS: readonly string[] = [];

const nothing = () => {};

/** No marks: every conversation is at rest. */
const NO_ACTIVITIES: Activities = new Map();

/** No search: nothing in a row is marked. */
const NO_WORDS: string[] = [];

/**
 * A text with the search's words in it marked (markedParts). Each piece is written as text, so a title or an
 * engine's snippet is never read as markup.
 */
function Marked({ text, words }: { text: string; words: string[] }): ReactNode {
  if (!words.length) return text;
  return markedParts(text, words).map((part, i) =>
    // The pieces of one text, in order: their place is their key.
    part.mark ? <mark key={i}>{part.text}</mark> : <Fragment key={i}>{part.text}</Fragment>,
  );
}

/**
 * One saved conversation as a list row: its checkbox, the title, the sentence about it, its mode as a tag, where and
 * when, then its ⋯ menu (rowMenu), which holds Delete too. The title is the row's one link, and app.css stretches it
 * over the row, so a press anywhere but the checkbox and the menu's button opens it.
 * The row is quail's own <li>, not Astryx's ListItem, whose slots are spans and cannot hold a checkbox field.
 * Renaming turns the title into a field in place, in the row itself, so the list does not move: Enter saves and Esc
 * cancels, as the muted words beside it say. When it closes, the focus goes back to the menu button it came from.
 *
 * It is memoised, and its callbacks take the conversation so the page can pass the same functions to every row: a
 * list of 200 is some 7,700 elements, and a tick or a keystroke should redraw the rows it changes, not all of them.
 */
export const SessionItem = memo(function SessionItem({
  session,
  defaultFolders = NO_FOLDERS,
  says = 'day',
  now,
  words = NO_WORDS,
  previewing = false,
  unseen = false,
  selected,
  actions,
  deleting = false,
  onSelect,
  onDelete,
  onInspect,
  onPin = nothing,
  renames,
  startRenaming = false,
}: {
  session: ShownSession;
  /** The folders whose name says nothing about a conversation (findDefaultFolders): its row leaves them out. */
  defaultFolders?: readonly string[];
  /** What the heading over the row says already (rowMeta): under any but a day's, the row says its own day. */
  says?: GroupSays;
  /** The time the row's day is worded for, when it says one. */
  now?: number;
  /** The search's words (searchWords), marked wherever the row shows them. */
  words?: string[];
  /** The Preview panel beside the list shows this conversation. */
  previewing?: boolean;
  /** It has a reply its owner has not seen. */
  unseen?: boolean;
  selected: boolean;
  actions: SessionActions;
  /** A delete is running: the menu's Delete waits for it, so its question is never one whose Delete does nothing. */
  deleting?: boolean;
  /** The checkbox changed; `range` when Shift was held, to take every row since the last one touched. */
  onSelect: (id: string, checked: boolean, range: boolean) => void;
  onDelete: (session: ShownSession) => void;
  onInspect: (session: ShownSession) => void;
  onPin?: (session: ShownSession, pinned: boolean) => void;
  /** Keeps a title being typed when the row moves in the list or leaves it. */
  renames?: RenameKeeper;
  /** Lets a static render begin with the rename form open. */
  startRenaming?: boolean;
}) {
  const [renaming, setRenaming] = useState(startRenaming);
  // The row's button, to find the menu button when the rename form closes.
  const buttons = useRef<HTMLDivElement>(null);
  const wasRenaming = useRef(renaming);
  useEffect(() => {
    // The form took the focus when Rename was chosen; closing it with Enter or Esc would drop the focus to the top of
    // the page. Closed by the focus going elsewhere, it stays there.
    const dropped = !document.activeElement || document.activeElement === document.body;
    if (wasRenaming.current && !renaming && dropped) buttons.current?.querySelector<HTMLElement>('button')?.focus();
    wasRenaming.current = renaming;
  }, [renaming]);
  const [title, setTitle] = useState(session.title ?? '');
  const [refused, setRefused] = useState<string>();
  const [saving, runSave] = usePending();
  // A checkbox's change event does not say whether Shift was held; the press before it does.
  const shift = useRef(false);
  const name = sessionName(session);
  const keysId = useId();
  useKeptRename(
    renames,
    { id: session.id, name },
    () => (renaming && !saving ? title : undefined),
    (typed) => {
      setTitle(typed);
      setRenaming(true);
    },
  );
  const save = () => {
    if (!title.trim() || saving) return;
    setRefused(undefined);
    saveAndClose(
      runSave,
      () => actions.rename(session.id, title.trim()),
      () => setRenaming(false),
    ).catch((e: Error) => setRefused(e.message));
  };
  const items = () =>
    rowMenu(session, {
      pinned: session.pinnedAt !== undefined,
      deleting,
      onRename: () => {
        setTitle(session.title ?? '');
        setRenaming(true);
      },
      onInspect,
      onDelete,
      onPin,
      desktop: desktopBridge(),
    });
  const moreName = `More for ${name}`;
  const { row, menu } = useRowMenu(moreName, items);
  return (
    <li
      className="session-row"
      data-session={session.id}
      data-selected={selected || undefined}
      data-previewing={previewing || undefined}
      data-unseen={unseen || undefined}
      {...row}
    >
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
          onChange={(checked) => onSelect(session.id, checked, shift.current)}
        />
      </div>
      <div className="session-text">
        {renaming ? (
          <form
            className="session-rename"
            onSubmit={(e) => {
              e.preventDefault();
              save();
            }}
            onBlur={(e) => {
              const leftFor = e.relatedTarget instanceof Node ? e.relatedTarget : null;
              const cancels = renameBlurCancels({
                saving,
                stayedInside: leftFor !== null && e.currentTarget.contains(leftFor),
                pageHasFocus: document.hasFocus(),
              });
              if (cancels) setRenaming(false);
            }}
          >
            {/* Rename was chosen from the menu, so typing the new title is next. */}
            <TextInput
              label="Title"
              isLabelHidden
              size="sm"
              value={title}
              onChange={setTitle}
              isReadOnly={saving}
              hasAutoFocus
              status={refused ? { type: 'error', message: refused } : undefined}
              aria-describedby={keysId}
              // Esc is the field's own here: it closes neither a dialog nor the Preview panel.
              onKeyDown={onEscape(() => setRenaming(false))}
            />
            {/* A touch screen has no Esc key: tapping away cancels there, and app.css shows the words for it. */}
            <span className="session-rename-keys" id={keysId}>
              {saving ? (
                'Saving…'
              ) : (
                <>
                  <span className="session-rename-typed">Enter to save, Esc to cancel</span>
                  <span className="session-rename-touch">Return to save, tap away to cancel</span>
                </>
              )}
            </span>
          </form>
        ) : (
          <a className="row-title" href={`/c/${session.id}`} aria-current={previewing || undefined}>
            <Marked text={name} words={words} />
            {unseen && (
              <>
                {' '}
                <ActivityMark activity="unseen" />
              </>
            )}
          </a>
        )}
        {session.description && (
          <span className="session-description">
            <Marked text={session.description} words={words} />
          </span>
        )}
        <span className="session-meta">
          {/* A small rounded tag in the mode's own colour (app.css). */}
          <span className="session-mode" data-mode={session.mode}>
            {modeLabel(session.mode)}
          </span>
          <span>{rowMeta(session, defaultFolders, { says, now })}</span>
        </span>
        {/* Found in its messages: the line that holds the words, in place of saying so. */}
        {session.inMessages && session.snippet && (
          <span className="session-snippet">
            <Marked text={session.snippet} words={words} />
          </span>
        )}
      </div>
      <div className="row-actions session-actions" ref={buttons}>
        <RowMore className="session-more" label={moreName} items={items()} />
      </div>
      {menu}
    </li>
  );
});

/**
 * The saved conversations under their headings: the pinned ones under Pinned, then a heading for each day they were
 * last active, or for each project (listGroups). An empty list says how to start one, or, under a search or a filter,
 * that nothing matched. `narrow` is the phone layout, which sets a row's parts closer together so the text keeps most
 * of it.
 */
export function SessionList({
  groups,
  now = Date.now(),
  defaultFolders = NO_FOLDERS,
  selected,
  actions,
  query = '',
  filter = NO_FILTER,
  activities = NO_ACTIVITIES,
  deleting = false,
  narrow = false,
  onSelect,
  onDelete,
  onInspect,
  onPin = nothing,
  renames,
  onClearSearch = nothing,
  onClearFilters = nothing,
  previewing,
}: {
  groups: ListGroup[];
  /** The time the groups were worked out for, which a row that says its own day is worded for too. */
  now?: number;
  /** The folders a row leaves out (findDefaultFolders). */
  defaultFolders?: readonly string[];
  selected: ReadonlySet<string>;
  actions: SessionActions;
  query?: string;
  filter?: SessionFilter;
  /** The marks the sidebar draws. This list shows only which conversations have a new reply. */
  activities?: Activities;
  deleting?: boolean;
  narrow?: boolean;
  onSelect: (id: string, checked: boolean, range: boolean) => void;
  onDelete: (session: ShownSession) => void;
  onInspect: (session: ShownSession) => void;
  onPin?: (session: ShownSession, pinned: boolean) => void;
  renames?: RenameKeeper;
  /** Empties the search box: the way back when a search found nothing. */
  onClearSearch?: () => void;
  /** Releases the chips and the project: the way back when a filter found nothing. */
  onClearFilters?: () => void;
  /** The conversation the Preview panel shows, whose row is marked. */
  previewing?: string;
}): ReactNode {
  const id = useId();
  const words = useMemo(() => searchWords(query), [query]);
  if (!groups.length) {
    return query.trim() || isFiltered(filter) ? (
      <NoMatches query={query.trim()} filter={filter} onClearSearch={onClearSearch} onClearFilters={onClearFilters} />
    ) : (
      <SessionsEmpty />
    );
  }
  return (
    <div className="session-days" data-narrow={narrow || undefined}>
      <SteadyRows rows={groups}>
        {(steady) =>
          steady.map((group, i) => (
            <section key={group.key}>
              {/* By its place, not its key: a folder's path is no id. */}
              <h2 className="session-day" id={`${id}-${i}`}>
                {group.label}
              </h2>
              {/* biome-ignore lint/a11y/noRedundantRoles: Safari drops a list's role once list-style is none. */}
              <ul className="session-list" role="list" aria-labelledby={`${id}-${i}`}>
                {group.rows.map((session) => (
                  <SessionItem
                    key={session.id}
                    session={session}
                    defaultFolders={defaultFolders}
                    says={group.says}
                    now={group.says === 'day' ? undefined : now}
                    words={words}
                    previewing={session.id === previewing}
                    unseen={activities.get(session.id) === 'unseen'}
                    selected={selected.has(session.id)}
                    actions={actions}
                    deleting={deleting}
                    onSelect={onSelect}
                    onDelete={onDelete}
                    onInspect={onInspect}
                    onPin={onPin}
                    renames={renames}
                  />
                ))}
              </ul>
            </section>
          ))
        }
      </SteadyRows>
    </div>
  );
}

/**
 * The page when nothing is saved: the one empty state, with no search box or filters over it. It is a component of
 * its own so that what an empty page shows (the empty nest over a line) is drawn in one place.
 */
export function SessionsEmpty(): ReactNode {
  return <NothingYet text="No conversations yet. Start one from New." />;
}

/**
 * The line in place of the list when a search or a filter found nothing, followed by the way back: Clear search when
 * there are words in the box, and Clear filters when a filter is on.
 */
function NoMatches({
  query,
  filter,
  onClearSearch,
  onClearFilters,
}: {
  query: string;
  filter: SessionFilter;
  onClearSearch: () => void;
  onClearFilters: () => void;
}) {
  const filtered = isFiltered(filter);
  return (
    <div className="session-nomatch">
      <Text type="supporting">
        {query
          ? `No conversations match “${query}”${filtered ? ' with these filters' : ''}.`
          : 'No conversations match these filters.'}
      </Text>
      {query && <Button variant="secondary" size="sm" label="Clear search" onClick={onClearSearch} />}
      {filtered && <Button variant="secondary" size="sm" label="Clear filters" onClick={onClearFilters} />}
    </div>
  );
}

/**
 * Preview's contents: the sentence about the conversation, its facts, and where it starts and where it stands,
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

/**
 * Preview as a dialog: read-only, about one conversation, under its title, for a page too narrow for the panel
 * (SessionPeek). Its contents load when it opens.
 */
export function SessionInspect({
  request,
  session,
  onClose,
}: {
  request: Request;
  /** The conversation to show; the sidebar's Recent passes its own row, which has only these. */
  session: Pick<SessionRow, 'id' | 'title'> | undefined;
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
        subtitle="Preview"
        onOpenChange={onOpenChange}
      />
      {session && <SessionGlancePanel key={session.id} request={request} sessionId={session.id} />}
    </Dialog>
  );
}

/**
 * Preview as a panel beside the list, where the page has room for one (previewFits): the list stays in reach, its
 * row is marked, and ↓ and ↑ move to the next row and the one before; Esc or the close button closes it. The page
 * listens for the keys (previewKey), which the panel names for a screen reader and says in muted type at its foot.
 */
export function SessionPeek({
  request,
  session,
  panelRef,
  onClose,
}: {
  request: Request;
  session: ShownSession;
  /** The panel itself, which the page puts the focus on as it opens. */
  panelRef?: Ref<HTMLElement>;
  onClose: () => void;
}): ReactNode {
  const id = useId();
  return (
    <aside
      className="session-peek"
      ref={panelRef}
      tabIndex={-1}
      aria-labelledby={`${id}-title`}
      aria-keyshortcuts="ArrowUp ArrowDown Escape"
    >
      <header className="session-peek-head">
        <div className="session-peek-name">
          <h2 id={`${id}-title`} className="session-peek-title">
            {sessionName(session)}
          </h2>
          <p className="session-peek-sub">Preview</p>
        </div>
        <IconButton variant="ghost" size="sm" label="Close Preview" icon={<Icon icon={Xmark} />} onClick={onClose} />
      </header>
      <SessionGlancePanel key={session.id} request={request} sessionId={session.id} />
      <p className="session-peek-keys">↑ ↓ to move, Esc to close</p>
    </aside>
  );
}

/** The width of an element as it is laid out, kept up to date; undefined until it has been measured. */
function useWidth(ref: { current: HTMLElement | null }): number | undefined {
  const [width, setWidth] = useState<number>();
  useEffect(() => {
    const element = ref.current;
    if (!element || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width));
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref]);
  return width;
}

/** Keyed by conversation by its callers: a panel for another one starts empty rather than showing the last one's details. */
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

/** A finished delete: what became of each conversation, and whether the ones that stayed are still ticked. */
export interface DeleteDone {
  outcome: DeleteOutcome;
  stillSelected: boolean;
}

/**
 * What a delete did, as deleteReport words it: the counts as the banner's title and the reason under it. Quiet when
 * all went, an alert when some did not. It takes the focus when it appears: the row or the dialog that had it is
 * gone, and a screen reader or a keyboard would otherwise start again from the top of the page.
 */
export function DeleteResult({
  result,
  onDismiss,
  next,
}: {
  result?: DeleteDone;
  onDismiss: () => void;
  /** What takes the focus when it is dismissed. */
  next: Next;
}): ReactNode {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!result) return;
    // The question's dialog gives the focus back to the button that opened it once it has finished closing, which
    // on a phone is after a short delete has ended. So the banner waits for the dialog, for two seconds at most.
    let frame = 0;
    let waits = 120;
    const focus = () => {
      if (document.querySelector('dialog[open]') && waits-- > 0) frame = requestAnimationFrame(focus);
      else box.current?.focus();
    };
    focus();
    return () => cancelAnimationFrame(frame);
  }, [result]);
  if (!result) return null;
  const { deleted, gone, failed } = result.outcome;
  const report = deleteReport(result.outcome, { stillSelected: result.stillSelected });
  return (
    <div ref={box} tabIndex={-1}>
      <RisingBanner
        status={failed.length ? (deleted.length + gone.length ? 'warning' : 'error') : 'success'}
        title={report.title}
        description={report.description}
        role={failed.length ? 'alert' : 'status'}
        collapsible={false}
        endContent={<Dismiss onDismiss={onDismiss} next={next} />}
      />
    </div>
  );
}

/** A conversation's row on the page, found by comparing ids rather than by a selector made of one. */
function sessionRow(id: string): HTMLElement | undefined {
  return [...document.querySelectorAll<HTMLElement>('.session-row')].find(
    (li) => li.getAttribute('data-session') === id,
  );
}

/**
 * The conversations of the project the page is filtered on (`folder`, or '' for none), as the engine picks them: the
 * `loaded` ones are only the newest of every project's. They are read again whenever those are. `rows` is undefined for
 * no project, until they come, and on an engine that can't pick them: then the loaded ones in the folder are shown.
 */
function useProjectRows(
  saved: SavedStore,
  folder: string,
  loaded: SessionRow[] | undefined,
): { rows?: SessionRow[]; error?: string; isWaiting: boolean; reload: () => void } {
  const asked = loaded && folder;
  // `loaded` is a new list each time it is read, which is when this one is read again.
  const { data, error, reload } = useLoad(
    async () => (asked ? { folder: asked, rows: await saved.inFolder(asked) } : undefined),
    [saved, asked, loaded],
  );
  const answer = data?.folder === folder ? data : undefined;
  return { rows: answer?.rows, error, reload, isWaiting: folder !== '' && !answer && error === undefined };
}

/** The ⋯ button of a conversation's row on the page. */
function rowMenuButton(id: string): HTMLElement | undefined {
  return sessionRow(id)?.querySelector<HTMLElement>('.session-more') ?? undefined;
}

/**
 * The Conversations page: New conversation beside its title, the search box and filters, the selection row, then the
 * list by day or by project, with Preview beside it as a panel where there is room. Opening a row resumes it (the
 * conversation page attaches or reopens). The query comes from the address (?q=) and goes back to it through onQuery,
 * so a refresh or Back keeps the search. With a project picked, its own conversations are the list (useProjectRows):
 * what the chips count and the search looks through. The engine decides what may be deleted (a conversation that is
 * open may not): each delete is its own request, and the page says how many went and why the rest did not. With nothing
 * saved there is only the empty state.
 */
export function SessionsPage({
  request,
  saved,
  activities,
  query,
  onQuery,
  folder = '',
  onFolder = nothing,
}: {
  /** For what the store does not cover: the default folders and Preview's glance. */
  request: Request;
  /** The saved conversations, shared with the sidebar's Recent list: a change made here shows there too. */
  saved: SavedStore;
  /** The marks the sidebar draws, for the conversations with a new reply. */
  activities?: Activities;
  query: string;
  onQuery: (query: string) => void;
  /** The project the address picks, by its folder: the selector shows it, and one chosen there is told to `onFolder`. */
  folder?: string;
  onFolder?: (folder: string) => void;
}): ReactNode {
  const { isMobile } = useAppShellMobile();
  const [error, setError] = useState<string>();
  const [filter, setFilter] = useState<SessionFilter>({ ...NO_FILTER, project: folder });
  // Back, or a link to another project's conversations, changes the address under a page that stays.
  useEffect(() => setFilter((now) => (now.project === folder ? now : { ...now, project: folder })), [folder]);
  const chooseFilter = (next: SessionFilter) => {
    setFilter(next);
    if (next.project !== filter.project) onFolder(next.project);
  };
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  // The row whose checkbox was touched last: where a Shift-click's range starts.
  const anchor = useRef<string>(undefined);
  const { asking, question, ask, close: stopAsking } = useDeleteQuestion<ShownSession>();
  const [deleting, setDeleting] = useState<{ done: number; total: number }>();
  // One delete at a time: a second press while one runs does nothing (guardPending).
  const [, runDelete] = usePending();
  const [done, setDone] = useState<DeleteDone>();
  const [inspecting, setInspecting] = useState<ShownSession>();
  // The row and the panel beside it: Preview is a panel when they have room for one, else a dialog.
  const browse = useRef<HTMLDivElement>(null);
  const width = useWidth(browse);
  const asPanel = !isMobile && previewFits(width);
  const peek = useRef<HTMLElement>(null);
  // Kept in this browser, and read when the page opens. Outside a page (a test, a server render) it is by day:
  // touching localStorage in Node would only raise a warning.
  const [groupBy, setGroupBy] = useState<GroupBy>(() =>
    typeof document === 'undefined' ? 'day' : readGroupBy(browserStorage()),
  );
  const chooseGroupBy = (by: GroupBy) => {
    setGroupBy(by);
    writeGroupBy(by, browserStorage());
  };

  const text = query.trim();
  const view = useSaved(saved, SESSIONS_LIMIT);
  const loadedRows = savedRows(view, SESSIONS_LIMIT);
  const { project } = filter;
  const inProject = useProjectRows(saved, project, loadedRows);
  const listRows = inProject.rows ?? loadedRows;
  // Where a conversation without a project opens; a row in one names no folder. Until they come, or if they don't,
  // every row names its folder.
  const folders = useLoad(() => findDefaultFolders(request), [request]);
  const searchBox = useRef<HTMLInputElement>(null);
  // The engine's search of every conversation's messages, or of the project's. It is asked once the typing pauses, not
  // on each key, and its answer is kept with its text, so one for earlier words is not shown (searchRunner has the
  // rules), and with its project.
  const [found, setFound] = useState<SearchAnswer<SessionRow[]> & { project: string }>();
  const [search, setSearch] = useState<SearchRunner>();
  useEffect(() => {
    const runner = searchRunner<SessionRow[]>({
      search: (words) => saved.search(words, project),
      deliver: (answer) => setFound({ ...answer, project }),
    });
    setSearch(runner);
    return () => runner.stop();
  }, [saved, project]);
  useEffect(() => search?.ask(text), [search, text]);
  const searchAgain = useCallback(() => search?.again(), [search]);
  // A rename, pin or delete made through the store leaves the search's hits as they were before it: ask again.
  const seenEdits = useRef(view.edits);
  useEffect(() => {
    if (view.edits === seenEdits.current) return;
    seenEdits.current = view.edits;
    searchAgain();
  }, [view.edits, searchAgain]);
  // The same object from one render to the next, as the row callbacks below are, so a memoised row is not redrawn.
  const actions = useMemo(() => sessionActions(saved, setError), [saved]);
  const renames = useRenameKeeper((lost) => setError(renameLostText(lost, view)));

  const answer = found?.text === text && found.project === project ? found : undefined;
  const hits = answer?.rows;
  // The engine's pick of a project's conversations is not picked over again here: one reached through a link carries
  // its folder's real path, and not the one the address names.
  const isPicked = inProject.rows !== undefined;
  const shown = useMemo(
    () => shownSessions({ loaded: listRows ?? [], hits, text, filter: isPicked ? { ...filter, project: '' } : filter }),
    [listRows, hits, text, filter, isPicked],
  );
  // The headings are worded for the day the list was last worked out on; any change to the list works them out again.
  const [groups, now] = useMemo(() => {
    const at = Date.now();
    return [listGroups(shown, { by: groupBy, now: at, defaults: folders.data ?? NO_FOLDERS }), at] as const;
  }, [shown, groupBy, folders.data]);
  // The rows in the order they are drawn, the pinned ones first: what a Shift-click's range runs along.
  const order = useMemo(() => groups.flatMap((g) => g.rows.map((s) => s.id)), [groups]);
  const selection = useMemo(() => keepShown(selected, order), [selected, order]);
  // A row a filter has hidden leaves the selection for good; it does not come back selected when the filter is cleared.
  useEffect(() => {
    if (selection !== selected) setSelected(selection);
  }, [selection, selected]);

  // A rename or a pin from the list reads it again: Preview shows the row as it is now.
  const inspected = previewedRow(shown, inspecting);
  // What the row callbacks and the Preview keys read when they run: they are made once, so they cannot close over
  // this render's values.
  const latest = useRef({ selection, order, shown, previewing: inspecting?.id });
  latest.current = { selection, order, shown, previewing: inspecting?.id };
  const select = useCallback((id: string, checked: boolean, range: boolean) => {
    const { selection, order } = latest.current;
    setSelected(toggleSelected(selection, order, id, { checked, range, anchor: anchor.current }));
    anchor.current = id;
  }, []);
  const askToDelete = useCallback((session: ShownSession) => void ask([session]), [ask]);

  // Preview's panel takes the focus as it opens, so its keys and its close button are where the keyboard is.
  const previewOpen = inspecting !== undefined;
  useEffect(() => {
    if (asPanel && previewOpen) peek.current?.focus({ preventScroll: true });
  }, [asPanel, previewOpen]);
  // As ↓ and ↑ move it, the row it shows is kept in sight.
  const previewed = inspecting?.id;
  useEffect(() => {
    if (!asPanel || previewed === undefined) return;
    browse.current?.querySelector('.session-row[data-previewing]')?.scrollIntoView({ block: 'nearest' });
  }, [asPanel, previewed]);
  // Closing the panel gives the focus back to the row it last showed, which ↓ and ↑ may have moved from the one
  // whose menu opened it.
  const closePreview = useCallback(() => {
    const { previewing } = latest.current;
    setInspecting(undefined);
    if (previewing === undefined) return;
    sessionRow(previewing)?.querySelector<HTMLElement>('a.row-title')?.focus();
  }, []);
  useEffect(() => {
    if (!asPanel) return;
    const onKey = (e: KeyboardEvent) => {
      const { previewing, order, shown } = latest.current;
      const key = previewing === undefined ? undefined : previewKey(e);
      if (previewing === undefined || !key) return;
      e.preventDefault();
      if (key === 'close') return closePreview();
      const next = shown.find((s) => s.id === stepPreview(order, previewing, key));
      if (next) setInspecting(next);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [asPanel, closePreview]);
  // The buttons that pressed these go with the line they followed: the focus goes to the search box instead.
  const clearSearch = () => {
    onQuery('');
    searchBox.current?.focus();
  };
  const clearFilters = () => {
    chooseFilter(NO_FILTER);
    searchBox.current?.focus();
  };
  // A pin moves the row under another heading, where it is drawn anew, and the focus on its ⋯ would drop to the top
  // of the page: once the reloaded list shows it moved, the focus goes to the moved row's ⋯.
  const moving = useRef<{ id: string; pinned: boolean }>(undefined);
  useEffect(() => {
    const move = moving.current;
    if (!move) return;
    const where = pinMoved(shown, move);
    if (where === 'waiting') return;
    moving.current = undefined;
    if (where === 'shown') rowMenuButton(move.id)?.focus();
  }, [shown]);
  // A failure is on the page's error line already, and leaves the row where it was.
  const pin = useCallback(
    (session: ShownSession, pinned: boolean) => {
      moving.current = { id: session.id, pinned };
      void actions.pin(session.id, pinned).catch(() => {
        moving.current = undefined;
      });
    },
    [actions],
  );

  const remove = async (rows: ShownSession[]) => {
    stopAsking();
    const outcome = await runDelete(async () => {
      setError(undefined);
      setDone(undefined);
      setDeleting({ done: 0, total: rows.length });
      try {
        return await saved.remove(
          rows.map((s) => s.id),
          (n) => setDeleting({ done: n, total: rows.length }),
        );
      } finally {
        setDeleting(undefined);
      }
    });
    // Undefined when a delete was already running: that one reports for itself.
    if (!outcome) return;
    const ticked = latest.current.selection;
    setDone({ outcome, stillSelected: outcome.failed.length > 0 && outcome.failed.every((f) => ticked.has(f.id)) });
    // A conversation that went takes its Preview with it.
    const gone = new Set([...outcome.deleted, ...outcome.gone]);
    setInspecting((open) => (open && gone.has(open.id) ? undefined : open));
  };

  const saysNothingYet = inProject.isWaiting && shown.length === 0;
  const state = saysNothingYet ? 'loading' : pageState(loadedRows);
  const rows = listRows ?? [];
  // At the limit, with no search, the list is the newest of what is saved; a search reaches all of it.
  const newest = onlyNewest(rows, text);
  // Where the focus goes from a dismissed banner: the search box, or New conversation once nothing is left to search.
  const afterBanner: Next = () => searchBox.current ?? browse.current?.querySelector('a');
  // What the chips count and the title totals, so All and the title say the same number.
  const pool = conversationPool(rows, hits);
  return (
    <div className="session-browse" ref={browse}>
      <Page
        title="Conversations"
        page="sessions"
        count={state === 'list' ? countLine({ shown: shown.length, total: pool.length, newest }) : undefined}
        // The sidebar's New, with its icon: the page about conversations can start one.
        actions={<Button variant="primary" label="New conversation" href="/" icon={<Icon icon={ChatPlusIn} />} />}
      >
        {state !== 'empty' && (
          <SessionFilters
            rows={pool}
            // The project stands for its own conversations, whatever path they carry.
            elsewhere={inProject.rows && without(loadedRows ?? [], inProject.rows)}
            query={query}
            filter={filter}
            groupBy={groupBy}
            searchRef={searchBox}
            onQuery={onQuery}
            onFilter={chooseFilter}
            onGroupBy={chooseGroupBy}
          />
        )}
        <ErrorLine text={error} onDismiss={() => setError(undefined)} next={afterBanner} />
        <LoadError what="conversations" error={view.error} onRetry={saved.refresh} next={afterBanner} />
        <LoadError
          what="the project's conversations"
          error={inProject.error}
          onRetry={inProject.reload}
          next={afterBanner}
        />
        <LoadError what="the search of your messages" error={answer?.error} onRetry={searchAgain} next={afterBanner} />
        <DeleteResult result={done} onDismiss={() => setDone(undefined)} next={afterBanner} />
        {state === 'loading' && !view.error && <Loading text="Loading conversations…" />}
        {state === 'empty' && <SessionsEmpty />}
        {state === 'list' && (
          <>
            <SelectionBar
              selected={selection.size}
              shown={shown.length}
              // A filter that hides some says how many it shows beside the title; Select all is of those.
              newest={newest && shown.length === rows.length}
              state={selectAllState(selection, order)}
              deleting={deleting}
              narrow={isMobile}
              onSelectAll={(checked) => setSelected(checked ? new Set(order) : new Set())}
              onDelete={() => void ask(shown.filter((s) => selection.has(s.id)))}
            />
            <SessionList
              groups={groups}
              now={now}
              defaultFolders={folders.data}
              selected={selection}
              actions={actions}
              query={query}
              filter={filter}
              activities={activities}
              deleting={deleting !== undefined}
              narrow={isMobile}
              onSelect={select}
              onDelete={askToDelete}
              onInspect={setInspecting}
              onPin={pin}
              renames={renames}
              onClearSearch={clearSearch}
              onClearFilters={clearFilters}
              previewing={asPanel ? inspecting?.id : undefined}
            />
            {newest && (
              <Text type="supporting">
                These are the newest {SESSIONS_LIMIT} conversations. Search to find an older one.
              </Text>
            )}
          </>
        )}
        <AlertDialog
          isOpen={asking !== undefined}
          onOpenChange={(isOpen) => {
            if (!isOpen) stopAsking();
          }}
          title={question?.title ?? ''}
          description={question?.description ?? ''}
          cancelLabel={question?.cancel}
          actionLabel="Delete"
          actionVariant="destructive"
          isActionLoading={deleting !== undefined}
          onAction={() => {
            if (asking) void remove(asking);
          }}
        />
        {/* On a narrow page Preview is a dialog over the list. */}
        <SessionInspect
          request={request}
          session={asPanel ? undefined : inspected}
          onClose={() => setInspecting(undefined)}
        />
      </Page>
      {asPanel && inspected && (
        <SessionPeek request={request} session={inspected} panelRef={peek} onClose={closePreview} />
      )}
    </div>
  );
}
