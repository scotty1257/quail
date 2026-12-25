import { Badge } from '@astryxdesign/core/Badge';
import { Button } from '@astryxdesign/core/Button';
import { DropdownMenu } from '@astryxdesign/core/DropdownMenu';
import { Heading } from '@astryxdesign/core/Heading';
import { Icon } from '@astryxdesign/core/Icon';
import { IconButton } from '@astryxdesign/core/IconButton';
import { List, ListItem } from '@astryxdesign/core/List';
import { Section } from '@astryxdesign/core/Section';
import { Text } from '@astryxdesign/core/Text';
import { TextInput } from '@astryxdesign/core/TextInput';

import { type ReactNode, type RefObject, useEffect, useRef, useState } from 'react';
import type { Episode, MemoryEntity, MemoryEvent, MemoryRecord, Profile } from '../../../src/engine/protocol/results';
import { folded } from '../../../src/store/match';
import { literalMarkdown } from '../../../src/util/literalmarkdown';
import { firstField, useFocusAfterRow } from '../focus';
import { type AppIcon, Download, MoreHoriz, RefreshDouble, Undo as UndoIcon } from '../icons';
import { rowAction, rowSubjects } from '../rowname';
import { FactForm, isOutdated } from './FactForm';
import { NothingYet } from './Nest';
import { ErrorLine, LoadError, Loading, Page, type Request, ResultLine, shortDate, useLoad, usePending } from './page';

/** The kinds in the order the page shows them, with the heading each gets. */
const KINDS: [string, string][] = [
  ['identity', 'Who you are'],
  ['preference', 'Preferences'],
  ['relationship', 'People in your life'],
  ['routine', 'Routines'],
  ['goal', 'Goals'],
  ['project', 'Projects'],
  ['fact', 'Facts'],
];

const SOURCE_TEXT: Record<string, string> = {
  user: 'You added this',
  auto: 'Saved automatically',
  tool: 'Saved when you asked',
  import: 'Imported',
};

const SECTION_TEXT: Record<string, string> = {
  identity: 'Who you are',
  work: 'Work',
  preferences: 'Preferences',
  people: 'People',
  routines: 'Routines',
  goals: 'Goals',
};

const OP_TEXT: Record<string, string> = {
  add: 'Saved',
  edit: 'Edited',
  supersede: 'Replaced by a newer fact',
  delete: 'Forgotten',
  restore: 'Restored',
};

/** What the memory page can do; the page wires each to a data method. */
export interface MemoryActions {
  add: (text: string) => Promise<void>;
  /** Changes the fact's words only while it still says `was`: refused as outdated otherwise (isOutdated). */
  edit: (uid: string, text: string, was: string) => Promise<void>;
  forget: (uid: string) => Promise<void>;
  history: (uid: string) => Promise<MemoryEvent[]>;
  /** The fact as the engine has it now, whether it is still remembered or not. */
  now: (uid: string) => Promise<MemoryRecord>;
}

/** The profile's one button: whether a rebuild is running now, and what a press does. */
export interface ProfileRebuild {
  pending: boolean;
  onPress: () => void;
}

/** The profile's sections that say something, in the profile's order; none before the first build. */
function filledSections(profile?: Profile | null): [string, string][] {
  return profile ? Object.entries(profile.sections).filter(([, text]) => text?.trim()) : [];
}

/**
 * The words on the Profile section's button: Rebuild over a profile, Build profile before there is one (or while it
 * is empty), and Rebuilding… while either runs.
 */
export function profileButtonLabel(state: { built: boolean; rebuilding: boolean }): string {
  if (state.rebuilding) return 'Rebuilding…';
  return state.built ? 'Rebuild' : 'Build profile';
}

/**
 * Rebuild the profile with the fast model. Resolves to a notice when the new profile says nothing, so a build from no
 * facts is never a silent no-op, and to undefined otherwise; a failure rejects with the engine's sentence, which names
 * the fast model and what to check.
 */
export async function rebuildProfile(request: Request): Promise<string | undefined> {
  const { profile } = await request('memory.profile', { rebuild: true });
  if (filledSections(profile).length) return undefined;
  return 'The profile is empty: Quail found nothing about you in what it remembers. Add a few facts, or just talk to Quail, then build it again.';
}

/**
 * The Profile section: its heading with the one button that builds or rebuilds it, then the profile's parts, or a line
 * that says there is none yet. It shows even before the first build, so the button is always where the profile goes.
 */
function ProfileSection({ profile, rebuild }: { profile?: Profile | null; rebuild: ProfileRebuild }): ReactNode {
  const sections = filledSections(profile);
  const built = sections.length > 0;
  return (
    <Section variant="muted">
      <div className="profile-head">
        <Heading level={2}>Profile</Heading>
        <Button
          variant="ghost"
          size="sm"
          label={profileButtonLabel({ built, rebuilding: rebuild.pending })}
          tooltip="Build the profile from what Quail remembers"
          icon={<Icon icon={RefreshDouble} />}
          isDisabled={rebuild.pending}
          onClick={rebuild.onPress}
        />
      </div>
      {built ? (
        <dl className="profile">
          {sections.map(([key, text]) => (
            <div key={key}>
              <dt>
                <Text type="supporting">{SECTION_TEXT[key] ?? key}</Text>
              </dt>
              <dd>{text}</dd>
            </div>
          ))}
        </dl>
      ) : (
        <Text type="supporting">No profile yet. Quail builds one from what it remembers about you.</Text>
      )}
    </Section>
  );
}

/** What stands in place of the facts when there are none: whether nothing is remembered, or the search found none. */
export function noFactsText(o: { searching: boolean; others: number }): string {
  if (!o.searching) return 'Nothing remembered yet. Add a fact, or just talk to Quail.';
  // The people and conversations it did find are listed right under this line.
  return o.others > 0 ? 'No fact matches that search.' : 'Nothing in memory matches that search.';
}

/**
 * The loaded facts with those whose form is open (`open`, as each was when it opened) where they were: one the list
 * no longer has keeps its row, and one that is now of another kind its heading. A row that went, or was drawn anew
 * under another heading, would take what is being typed with it.
 */
function withOpenForms(memories: MemoryRecord[], open: MemoryRecord[]): MemoryRecord[] {
  const shown = memories.map((m) => {
    const kind = open.find((o) => o.uid === m.uid)?.kind ?? m.kind;
    return kind === m.kind ? m : { ...m, kind };
  });
  for (const kept of open) {
    if (memories.some((m) => m.uid === kept.uid)) continue;
    // The list is newest first (memoryList in src/engine/data.ts).
    const next = shown.findIndex((m) => m.created < kept.created);
    shown.splice(next < 0 ? shown.length : next, 0, kept);
  }
  return shown;
}

/**
 * What quail remembers, as the owner reads it: the profile first, then the facts grouped by kind, each with where it
 * came from, when, the conversation it came from and a badge when it is sensitive. Pure: the page passes the data in.
 */
export function MemoryView({
  memories,
  profile,
  actions,
  rebuild,
  searching = false,
  others = 0,
  lastFocus,
}: {
  memories: MemoryRecord[];
  profile?: Profile | null;
  actions: MemoryActions;
  rebuild: ProfileRebuild;
  /** The list is the matches of a search, so an empty one means nothing matched, not that nothing is remembered. */
  searching?: boolean;
  /** How many people and past conversations are listed under the facts: a search that matches no fact may find some. */
  others?: number;
  /** What takes the focus when the last fact is forgotten. */
  lastFocus?: RefObject<HTMLElement | null>;
}): ReactNode {
  const [open, setOpen] = useState<MemoryRecord[]>([]);
  const shown = withOpenForms(memories, open);
  const setForm = (memory: MemoryRecord, isOpen: boolean) =>
    setOpen((all) => [...all.filter((o) => o.uid !== memory.uid), ...(isOpen ? [memory] : [])]);
  const told = rowSubjects(shown.map((m) => ({ name: m.text })));
  const subjects = new Map(shown.map((m, i) => [m.uid, told[i]]));
  return (
    <>
      <ProfileSection profile={profile} rebuild={rebuild} />
      {memories.length === 0 && <NothingYet text={noFactsText({ searching, others })} />}
      {KINDS.map(([kind, heading]) => {
        const facts = shown.filter((m) => m.kind === kind);
        if (!facts.length) return null;
        return (
          <div key={kind} className="page-section">
            <Heading level={2}>{heading}</Heading>
            <List hasDividers>
              {facts.map((m) => (
                <Fact
                  key={m.uid}
                  memory={m}
                  subject={subjects.get(m.uid)}
                  unlisted={!memories.some((listed) => listed.uid === m.uid)}
                  actions={actions}
                  lastFocus={lastFocus}
                  onEditing={(isOpen) => setForm(m, isOpen)}
                />
              ))}
            </List>
          </div>
        );
      })}
    </>
  );
}

/** A fact's state when it first renders; a static render can start a row open to check its markup. */
export interface FactStart {
  editing?: boolean;
  history?: MemoryEvent[];
  error?: string;
}

/**
 * A fact's history: opened and closed by `toggle`, and read again while it is open whenever the page's data is, so an
 * edit or an undo shows in it at once. `events` is undefined while it is closed. A failed read closes it.
 */
function useHistory(
  memory: MemoryRecord,
  actions: MemoryActions,
  fail: (message: string) => void,
  start?: MemoryEvent[],
) {
  const [open, setOpen] = useState(!!start);
  const [events, setEvents] = useState(start);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a reload gives the fact a new record; the actions are the same.
  useEffect(() => {
    if (!open) return;
    let live = true;
    actions.history(memory.uid).then(
      (found) => live && setEvents(found),
      (e: Error) => {
        if (!live) return;
        setOpen(false);
        fail(e.message);
      },
    );
    return () => {
      live = false;
    };
  }, [open, memory]);
  const toggle = () => {
    setEvents(undefined);
    setOpen((o) => !o);
  };
  return { open, events: open ? events : undefined, toggle };
}

/**
 * One remembered fact as a list row. The edit form, the history and the error sit in a second list item under the
 * row, not in ListItem's label or description, which are inline or paragraph elements that cannot hold them. A fact
 * that is forgotten passes the focus to its neighbour, and the last one to `lastFocus`. `onEditing` hears the form open
 * and close; `unlisted` says that only the open form keeps the row on the page.
 */
export function Fact({
  memory,
  subject = memory.text,
  unlisted = false,
  actions,
  lastFocus,
  onEditing,
  start = {},
}: {
  memory: MemoryRecord;
  /** What its buttons say it is about, different from every other fact in the list (rowSubjects). */
  subject?: string;
  unlisted?: boolean;
  actions: MemoryActions;
  lastFocus?: RefObject<HTMLElement | null>;
  onEditing?: (isOpen: boolean) => void;
  start?: FactStart;
}) {
  const [editing, setEditing] = useState(start.editing ?? false);
  const [error, setError] = useState<string | undefined>(start.error);
  const history = useHistory(memory, actions, setError, start.history);
  const [forgetting, runForget] = usePending();
  const run = (p: Promise<unknown>) => p.catch((e: Error) => setError(e.message));
  const hasMore = editing || !!history.events || !!error;
  const row = useRef<HTMLLIElement>(null);
  const editButton = useRef<HTMLButtonElement>(null);
  const more = useRef<HTMLLIElement>(null);
  useFocusAfterRow(row, () => lastFocus?.current, more);
  const setForm = (isOpen: boolean) => {
    setEditing(isOpen);
    onEditing?.(isOpen);
  };
  return (
    <>
      <ListItem
        ref={row}
        className="fact-row"
        data-row="fact"
        label={
          <span className="row-title">
            {memory.text} {memory.sensitive && <Badge variant="warning" label="Sensitive" />}
          </span>
        }
        description={
          <Text type="supporting">
            {SOURCE_TEXT[memory.source] ?? memory.source}, {shortDate(memory.created)}
            {memory.sessionId && (
              <>
                {' '}
                in{' '}
                <a className="page-link" href={`/c/${memory.sessionId}`}>
                  this conversation
                </a>
              </>
            )}
          </Text>
        }
        endContent={
          !editing && (
            <span className="row-actions">
              <Button
                ref={editButton}
                variant="ghost"
                label="Edit"
                aria-label={rowAction('Edit', subject)}
                onClick={() => setForm(true)}
              />
              <Button
                variant="ghost"
                label="History"
                aria-label={rowAction('History', subject)}
                aria-expanded={history.open}
                onClick={history.toggle}
              />
              <Button
                variant="destructive"
                label={forgetting ? 'Forgetting…' : 'Forget'}
                aria-label={rowAction(forgetting ? 'Forgetting…' : 'Forget', subject)}
                isDisabled={forgetting}
                onClick={() => void run(runForget(() => actions.forget(memory.uid)))}
              />
            </span>
          )
        }
      />
      {hasMore && (
        <li className="fact-more" ref={more}>
          {editing && (
            <FactForm
              memory={memory}
              unlisted={unlisted}
              actions={actions}
              opener={editButton}
              onClose={() => setForm(false)}
              onError={setError}
            />
          )}
          {history.events && (
            <Section variant="muted">
              <ol className="history" aria-label="History">
                {history.events.map((e) => (
                  <li key={e.uid}>
                    {OP_TEXT[e.op] ?? e.op} {shortDate(e.at)} on {e.origin}: {e.record.text}
                  </li>
                ))}
              </ol>
            </Section>
          )}
          <ErrorLine
            text={error}
            onDismiss={() => setError(undefined)}
            next={() => firstField(more)() ?? editButton.current}
          />
        </li>
      )}
    </>
  );
}

/**
 * What the facts' rows can do. A failure rejects, so the fact shows it on its own error line and an edit form stays
 * open with the text; a success reloads the page's data, and so does an edit refused because the fact is not what the
 * page shows.
 */
export function memoryActions(request: Request, reload: () => void): MemoryActions {
  return {
    add: (text) => request('memory.add', { text }).then(reload),
    edit: (uid, text, was) =>
      request('memory.edit', { uid, text, was }).then(reload, (e) => {
        if (isOutdated(e)) reload();
        throw e;
      }),
    forget: (uid) => request('memory.forget', { uid }).then(reload),
    history: async (uid) => (await request('memory.history', { uid })).events,
    now: async (uid) => (await request('memory.history', { uid })).memory,
  };
}

/** One item of the Memory page's menu: what it says, and whether it takes a press now. */
export interface MemoryMenuItem {
  id: 'undo' | 'export';
  label: string;
  isDisabled: boolean;
}

/**
 * The Memory page's menu, at the end of the title's line: Undo last change and Export. While Undo runs it says so and
 * takes no second press; Export waits until there is something loaded to export. Rebuilding the profile is the Profile
 * section's own button, not an item here.
 */
export function memoryMenuItems(state: { undoing: boolean; loaded: boolean }): MemoryMenuItem[] {
  return [
    { id: 'undo', label: state.undoing ? 'Undoing…' : 'Undo last change', isDisabled: state.undoing },
    { id: 'export', label: 'Export', isDisabled: !state.loaded },
  ];
}

/**
 * The line under the Memory page's title while an undo or a profile rebuild runs: the menu closes on a press, and a
 * rebuild, which runs the fast model over up to 300 facts, can take many seconds, so a screen reader hears what is
 * happening. It also says that a fact was saved when the list can't show it (`addedHidden`). Empty otherwise.
 */
export function memoryStatus(state: { undoing: boolean; rebuilding: boolean; addedHidden?: boolean }): string {
  return [
    state.undoing && 'Undoing the last change…',
    state.rebuilding && 'Rebuilding profile…',
    state.addedHidden && 'Saved. The fact is not in the list because it does not match your search.',
  ]
    .filter(Boolean)
    .join(' ');
}

/** The icon before each of the menu's items. */
const MENU_ICON: Record<MemoryMenuItem['id'], AppIcon> = { undo: UndoIcon, export: Download };

/**
 * The line over a list the engine cut to fit (`more` is how many it left out), or undefined when it is whole. A
 * search looks through every memory, so it is the way to one that isn't shown.
 */
export function cutLine(list: { shown: number; more?: number; searching: boolean }): string | undefined {
  if (!list.more) return undefined;
  const [shown, all] = [list.shown, list.shown + list.more].map((n) => n.toLocaleString('en-US'));
  return list.searching
    ? `These are the newest ${shown} of ${all} matches. Add a word to narrow it down.`
    : `These are the newest ${shown} of ${all}. Search looks through all of them.`;
}

/** Every memory, newest first. One reply holds what fits in a frame, so this asks for the rest until there is none. */
async function everyMemory(request: Request): Promise<MemoryRecord[]> {
  const all: MemoryRecord[] = [];
  for (;;) {
    const last = all.at(-1);
    const { memories, more } = await request('memory.list', last ? { after: last.uid } : {});
    all.push(...memories);
    if (!more) return all;
  }
}

/** A fact just added, with the search and the list as they were: `before` is the data the page held then. */
interface Added {
  uid: string;
  query: string;
  before?: MemoryData;
}

/**
 * Whether the list leaves out the fact just added because of the search. Not said before the list has been read again
 * after the save, nor once the search has changed: what it hides then is no surprise.
 */
function addedHidden(added: Added | undefined, now: { query: string; data?: MemoryData }): boolean {
  if (!added || !now.data || !now.query.trim()) return false;
  if (added.query !== now.query || added.before === now.data) return false;
  return !now.data.memories.some((m) => m.uid === added.uid);
}

/** The people whose name holds the search's words, in any case, as the engine matches a fact; everyone without one. */
function peopleNamed(people: MemoryEntity[], query: string): MemoryEntity[] {
  const words = folded(query.trim());
  return people.filter((p) => folded(p.name).includes(words));
}

interface MemoryData {
  memories: MemoryRecord[];
  /** How many memories the list leaves out because they did not fit. */
  more?: number;
  profile: Profile | null;
  people: MemoryEntity[];
  episodes: Episode[];
}

/**
 * The memory page: loads the profile, facts, people and past conversations, and wires the actions. The search query
 * comes from the address (?q=) and goes back to it through onQuery, so a refresh or Back keeps it.
 */
export function MemoryPage({
  request,
  query,
  onQuery,
}: {
  request: Request;
  query: string;
  onQuery: (query: string) => void;
}): ReactNode {
  const [adding, setAdding] = useState('');
  const [addPending, runAdd] = usePending();
  const [undoPending, runUndo] = usePending();
  const [rebuildPending, runRebuild] = usePending();
  /** What came of the last undo or rebuild. `nth` counts them, so the same words twice are said twice (ResultLine). */
  const [notice, setNotice] = useState<{ text?: string; nth: number }>({ nth: 0 });
  const say = (text?: string) => setNotice((last) => ({ text, nth: last.nth + 1 }));
  const [error, setError] = useState<string>();
  const [added, setAdded] = useState<Added>();
  const addField = useRef<HTMLInputElement>(null);
  const searchField = useRef<HTMLInputElement>(null);
  const loaded = useLoad<MemoryData>(async () => {
    const wanted = query.trim() ? { query: query.trim() } : {};
    const [m, p, people, episodes] = await Promise.all([
      request('memory.list', wanted),
      request('memory.profile', {}),
      request('memory.people', {}),
      request('episodes.list', wanted),
    ]);
    return {
      memories: m.memories,
      more: m.more,
      profile: p.profile,
      people: peopleNamed(people.people, query),
      episodes: episodes.episodes,
    };
  }, [query]);
  // Each action clears the error of the one before it as it starts.
  const clear = () => setError(undefined);
  const act = async (p: Promise<unknown>) => {
    clear();
    try {
      await p;
      loaded.reload();
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const actions = memoryActions(request, loaded.reload);
  const data = loaded.data;
  const add = (text: string) => {
    // Cleared first, so the line is said again when a second fact is hidden too.
    setAdded(undefined);
    const saved = request('memory.add', { text }).then(({ memory }) => {
      setAdding('');
      setAdded({ uid: memory.uid, query, before: data });
    });
    void runAdd(() => act(saved));
  };
  const cut = data && cutLine({ shown: data.memories.length, more: data.more, searching: !!query.trim() });

  function exportAll() {
    clear();
    // Asked for again: the loaded list is only the matches while a search is typed, and only what fit in a frame.
    void everyMemory(request)
      .then(download)
      .catch((e: Error) => setError(e.message));
  }

  function download(memories: MemoryRecord[]) {
    const lines = memories.map((m) => `- ${literalMarkdown(m.text)} (${m.kind}, ${shortDate(m.created)})`);
    const url = URL.createObjectURL(
      new Blob([`# What Quail remembers\n\n${lines.join('\n')}\n`], { type: 'text/markdown' }),
    );
    const link = document.createElement('a');
    link.href = url;
    link.download = 'quail-memory.md';
    link.click();
    URL.revokeObjectURL(url);
  }

  // What each of the menu's items does, as its button did.
  const press: Record<MemoryMenuItem['id'], () => void> = {
    undo: () => void runUndo(() => act(request('memory.undo', {}).then((r) => say(r.notice || 'Nothing to undo.')))),
    export: exportAll,
  };
  // act reloads the page's data after the rebuild, so the new profile shows; a failure lands on the error line.
  const rebuild: ProfileRebuild = {
    pending: rebuildPending,
    onPress: () => void runRebuild(() => act(rebuildProfile(request).then(say))),
  };

  return (
    <Page
      title="Memory"
      width="wide"
      headWidth="form"
      actions={
        <DropdownMenu
          placement="below"
          alignment="end"
          items={memoryMenuItems({ undoing: undoPending, loaded: !!data }).map((item) => ({
            ...item,
            icon: MENU_ICON[item.id],
            onClick: press[item.id],
          }))}
          renderTrigger={(trigger) => (
            <IconButton
              variant="ghost"
              label="Memory actions"
              tooltip="Memory actions"
              icon={<Icon icon={MoreHoriz} />}
              {...trigger}
            />
          )}
        />
      }
    >
      {/* Always in the page, empty until an action runs: a screen reader announces a change to a live region it
          already knows, and may miss one that arrives with its words. */}
      <p className="memory-status" role="status" aria-live="polite">
        {memoryStatus({
          undoing: undoPending,
          rebuilding: rebuildPending,
          addedHidden: addedHidden(added, { query, data }),
        })}
      </p>
      {/* Plain text, as every other surface shows it: a memory's own `*` or `_` is no markup. */}
      <ResultLine {...notice} />
      <ErrorLine text={error} onDismiss={clear} next={() => addField.current} />
      <form
        className="inline-form"
        onSubmit={(e) => {
          e.preventDefault();
          if (adding.trim()) add(adding.trim());
        }}
      >
        <TextInput
          ref={addField}
          label="Add a fact"
          value={adding}
          onChange={setAdding}
          // It is emptied once the fact is saved, and what was typed meanwhile would go with it.
          isReadOnly={addPending}
          placeholder="Prefers tea in the morning"
        />
        <Button
          type="submit"
          variant="primary"
          label={addPending ? 'Adding…' : 'Add'}
          isDisabled={!adding.trim() || addPending}
        />
      </form>
      <div className="field-row">
        <TextInput ref={searchField} type="search" label="Search memory" value={query} onChange={onQuery} />
      </div>
      {cut && <Text type="supporting">{cut}</Text>}
      <LoadError what="memory" error={loaded.error} onRetry={loaded.reload} next={() => searchField.current} />
      {data ? (
        <MemoryView
          memories={data.memories}
          profile={data.profile}
          actions={actions}
          rebuild={rebuild}
          searching={!!query.trim()}
          others={data.people.length + data.episodes.length}
          lastFocus={addField}
        />
      ) : (
        !loaded.error && <Loading text="Loading memory…" />
      )}
      {data && data.people.length > 0 && (
        <div className="page-section">
          <Heading level={2}>People</Heading>
          <List hasDividers>
            {data.people.map((p) => (
              <ListItem
                key={p.id}
                label={p.name}
                description={<Text type="supporting">{p.memories === 1 ? '1 fact' : `${p.memories} facts`}</Text>}
              />
            ))}
          </List>
        </div>
      )}
      {data && data.episodes.length > 0 && (
        <div className="page-section">
          <Heading level={2}>Past conversations</Heading>
          <List hasDividers>
            {data.episodes.map((e) => (
              <ListItem
                key={e.sessionId}
                label={
                  e.saved ? (
                    <a className="row-title" href={`/c/${e.sessionId}`}>
                      {e.title}
                    </a>
                  ) : (
                    e.title
                  )
                }
                description={
                  <Text type="supporting">
                    {shortDate(e.at)}. {e.summary}
                  </Text>
                }
              />
            ))}
          </List>
        </div>
      )}
    </Page>
  );
}
