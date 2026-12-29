import { Button } from '@astryxdesign/core/Button';
import { Icon } from '@astryxdesign/core/Icon';
import { Text } from '@astryxdesign/core/Text';
import { TextInput } from '@astryxdesign/core/TextInput';
import { type ReactNode, type RefObject, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { SessionRow } from '../../../src/engine/protocol/results';
import { untilAnswered } from '../connection';
import type { DesktopBridge, RecentFolder } from '../desktop';
import { useFocusAfter } from '../focus';
import { type AppIcon, Folder, GitFork } from '../icons';
import type { Activities } from '../live';
import type { Mode } from '../pickers';
import {
  clonedProject,
  folderProject,
  foundProjects,
  type Glances,
  isSavedNews,
  orderedProjects,
  type Project,
  readGlances,
  titlesHolding,
} from '../projects';
import { RECENT_LIMIT } from '../recent';
import { isUnread, type SavedStore, useSaved } from '../saved';
import { countLine, modeChoices, type SearchAnswer, type SearchRunner, searchRunner } from '../sessions';
import { EggDialog, type SetEgg } from './EggDialog';
import { CountChip, SearchBox } from './Filters';
import { NestAction } from './Nest';
import { type ProjectActs, ProjectCards } from './ProjectCard';
import {
  ErrorLine,
  LoadError,
  type Loaded,
  Loading,
  Page,
  type Request,
  ResultLine,
  useBackInView,
  useLoad,
  useTypedSince,
} from './page';

/** projects.clone's params: the address, and a folder name only when one was given. */
export function cloneParams(url: string, name: string): { url: string; name?: string } {
  return name.trim() ? { url: url.trim(), name: name.trim() } : { url: url.trim() };
}

/** The id of the clone form, which the page's main button opens and shuts. A page has one. */
const CLONE_FORM_ID = 'clone-form';

/**
 * The clone form's field that a refused clone was about, while the form is open: the folder name when the engine's
 * sentence speaks of a name (too long, not one, or taken), and the address for everything else.
 */
function refusedField(sentence = ''): HTMLElement | undefined {
  const fields = document.getElementById(CLONE_FORM_ID)?.querySelectorAll('input') ?? [];
  const [address, folderName] = fields;
  return /\b(folder|project|another) name\b/.test(sentence) ? folderName : address;
}

/** What the clone form says when it stayed open because more was typed while the clone ran (useTypedSince). */
export const CLONED_SINCE_TEXT = 'Cloned, but not what you typed since. Press Clone again to clone that too.';

/** Clones what the form holds. Once that worked, `unlessTyped` runs what shuts the form, unless more was typed since. */
type Clone = (url: string, name: string, unlessTyped: (shut: () => void) => void) => Promise<void>;

/**
 * The clone form: a repository's address and, if wanted, a folder name. It opens with the address field focused,
 * since pressing the button was a request to type one. What was typed stays while a clone runs and after one fails; a
 * clone that works shuts the form, unless more was typed in it meanwhile. `underNest` centres it like the egg over it.
 */
export function CloneForm({
  cloning,
  onClone,
  underNest,
}: {
  cloning: boolean;
  onClone: Clone;
  underNest: boolean;
}): ReactNode {
  const [url, setUrl] = useState('');
  const [name, setName] = useState('');
  const { typedSince, sent } = useTypedSince(JSON.stringify([url, name]));
  return (
    <form
      id={CLONE_FORM_ID}
      className={underNest ? 'inline-form nest-form' : 'inline-form'}
      onSubmit={(e) => {
        e.preventDefault();
        if (!cloning) void onClone(url, name, sent());
      }}
    >
      <TextInput
        label="Repository address"
        value={url}
        onChange={setUrl}
        placeholder="https://github.com/you/repo.git"
        hasAutoFocus
      />
      <TextInput label="Folder name (optional)" value={name} onChange={setName} placeholder="repo-2" />
      <Button
        type="submit"
        variant="primary"
        label={cloning ? 'Cloning…' : 'Clone'}
        isDisabled={!url.trim() || cloning}
      />
      <ResultLine text={typedSince ? CLONED_SINCE_TEXT : undefined} />
    </form>
  );
}

/** What a clone does to the page, one step at a time, so the order can be tested without a browser. */
export interface CloneSteps {
  clone: () => Promise<unknown>;
  setCloning: (cloning: boolean) => void;
  /** Runs what shuts the form, unless more was typed in it while the clone ran. */
  unlessTyped: (shut: () => void) => void;
  /** Shuts the clone form. */
  shut: () => void;
  /** Puts the keyboard's focus on the button that opened the form. */
  focusOpener: () => void;
  reload: () => void;
  fail: (e: Error) => void;
}

/**
 * Clones a repository. When it works the form shuts, and the focus goes back to the button that opened it: the field
 * that had it is gone with the form, and a focus left on nothing starts the next Tab from the top of the page. A form
 * that was typed in meanwhile stays, and so does the focus. Then the list reloads, where the new card is the answer.
 * When it fails the form stays as it was, with the reason over the cards.
 */
export async function cloneProject(steps: CloneSteps): Promise<void> {
  steps.setCloning(true);
  try {
    await steps.clone();
    steps.unlessTyped(() => {
      steps.shut();
      steps.focusOpener();
    });
    steps.reload();
  } catch (e) {
    steps.fail(e as Error);
  } finally {
    steps.setCloning(false);
  }
}

/** What a conversation in a folder from the app's Projects page opens with. */
export interface FolderStart {
  cwd: string;
  mode: RecentFolder['mode'];
}

/**
 * What Open a folder starts: a conversation in the folder the owner picks in the native dialog, or nothing when the
 * dialog is cancelled. A folder the recent list holds opens in the mode it was last opened in, so picking a work
 * folder here does not turn it into a code one; a folder new to the list opens in code mode. The list is read when
 * the folder is picked, because another window may have opened it since this page loaded.
 */
export async function chosenFolderStart(
  desktop: Pick<DesktopBridge, 'chooseFolder' | 'recentFolders'>,
): Promise<FolderStart | undefined> {
  const path = await desktop.chooseFolder();
  if (!path) return undefined;
  const known = (await desktop.recentFolders()).find((f) => f.path === path);
  return { cwd: path, mode: known?.mode ?? 'code' };
}

/** The page's main button: Open a folder in the app, Clone a repository on the web. */
interface MainAction {
  label: string;
  icon: AppIcon;
  onPress: () => void;
  /** The form the button opens and shuts, and whether it is open. */
  form?: { id: string; isOpen: boolean };
}

/**
 * The main button, at the end of the page's title, or as the egg in the nest over `hint` when there is no project yet.
 * The one takes the other's place as the first project comes and the last goes, and the keyboard's focus with it.
 */
function MainButton({
  action,
  hint,
  main,
}: {
  action: MainAction;
  hint?: string;
  /** The button, wherever it stands. */
  main: RefObject<HTMLButtonElement | null>;
}): ReactNode {
  useFocusAfter(main, () => main.current);
  const { label, icon, onPress, form } = action;
  if (hint !== undefined) {
    const controls = form && { controls: form.id, expanded: form.isOpen };
    return <NestAction buttonRef={main} label={label} hint={hint} onPress={onPress} {...controls} />;
  }
  return (
    <Button
      ref={main}
      variant="primary"
      icon={<Icon icon={icon} />}
      label={label}
      aria-expanded={form?.isOpen}
      // The form is in the page only while it is open, and aria-controls must name something that is there.
      aria-controls={form?.isOpen ? form.id : undefined}
      onClick={onPress}
    />
  );
}

/** The most titles one search may ask the engine for: with a word many titles hold, no project should be left out. */
const TITLES_SEARCHED = 500;

/**
 * The saved conversations whose titles hold what is typed in the search box, however old. The engine is asked once the
 * typing pauses, and again with each `news` of the conversations; an answer for words since replaced is dropped
 * (searchRunner). Until the answer for `text` is in, the last one's rows that hold these words too stand for it, so a
 * card does not come and go with each key; `isSettled` says it is in, or never will be.
 */
function useTitles(
  saved: Pick<SavedStore, 'titles'>,
  text: string,
  news: number,
): { rows: readonly SessionRow[]; error?: string; isSettled: boolean; again: () => void } {
  const [found, setFound] = useState<SearchAnswer<SessionRow[]>>();
  const [search, setSearch] = useState<SearchRunner>();
  useEffect(() => {
    const titles = (words: string) => untilAnswered(() => saved.titles(words, TITLES_SEARCHED));
    const runner = searchRunner<SessionRow[]>({ search: titles, deliver: setFound });
    setSearch(runner);
    return () => runner.stop();
  }, [saved]);
  useEffect(() => search?.ask(text), [search, text]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: the count is the trigger, not a value the effect reads.
  useEffect(() => search?.again(), [search, news]);
  const isSettled = text === '' || found?.text === text;
  const rows = useMemo(
    () => (isSettled ? (found?.rows ?? []) : titlesHolding(found?.rows ?? [], text)),
    [found, isSettled, text],
  );
  return { rows, error: isSettled ? found?.error : undefined, isSettled, again: () => search?.again() };
}

/** How long a search may go on before the page says so. An answer comes within it, but for a slow connection's. */
const SEARCH_SAID_MS = 500;

/** Whether `isOn` has held for `ms` without a break: what is over sooner would only flash by. */
function useLasting(isOn: boolean, ms: number): boolean {
  const [hasLasted, setHasLasted] = useState(false);
  useEffect(() => {
    if (!isOn) return;
    const timer = setTimeout(() => setHasLasted(true), ms);
    return () => {
      clearTimeout(timer);
      setHasLasted(false);
    };
  }, [isOn, ms]);
  return isOn && hasLasted;
}

/** No marks: every conversation is at rest. */
const NO_ACTIVITIES: Activities = new Map();

/** What both pages take from the app around them. */
export interface ProjectsPageProps {
  request: Request;
  /** The saved conversations, shared with the sidebar: what the cards say is read again when they change. */
  saved: SavedStore;
  /** The marks the sidebar draws. */
  activities?: Activities;
}

/**
 * What the Projects page shows, in the app and on the web: the title with the count and the main button, the page's
 * own messages (`children`), the search box and the mode chips from two projects up, then the cards. `projects` is
 * undefined while they load; with none, the main button is the egg in the nest, over `hint`.
 */
export function ProjectsView({
  projects,
  action,
  hint,
  form,
  children,
  main,
  saved,
  news,
  activities = NO_ACTIVITIES,
  acts,
  setEgg,
}: {
  projects?: readonly Project[];
  action: MainAction;
  hint: string;
  /** The form the main button opened, under it. */
  form?: ReactNode;
  children?: ReactNode;
  main: RefObject<HTMLButtonElement | null>;
  saved: Pick<SavedStore, 'titles'>;
  /** useSavedNews: a search is asked again with each. */
  news: number;
  activities?: Activities;
  acts: ProjectActs;
  /** Saves the egg chosen for a project. Not given, no card offers to choose one. */
  setEgg?: SetEgg;
}): ReactNode {
  const [customized, setCustomized] = useState<Project>();
  const [eggError, setEggError] = useState<string>();
  const [query, setQuery] = useState('');
  const [mode, setMode] = useState<Mode>();
  const searchBox = useRef<HTMLInputElement>(null);
  const showAll = useRef<HTMLButtonElement>(null);
  const customizeEgg = (project: Project) => {
    setEggError(undefined);
    setCustomized(project);
  };
  const text = query.trim();
  const titles = useTitles(saved, text, news);
  const all = useMemo(() => orderedProjects(projects ?? []), [projects]);
  const shown = useMemo(
    () => foundProjects(all, { query: text, mode, titles: titles.rows }),
    [all, text, mode, titles.rows],
  );
  const isEmpty = projects?.length === 0;
  const isNarrowed = text !== '' || mode !== undefined;
  const hasNoMatch = all.length > 0 && shown.length === 0;
  const isSearching = useLasting(hasNoMatch && !titles.isSettled, SEARCH_SAID_MS);
  return (
    <Page
      title="Projects"
      page="projects"
      width="wide"
      count={all.length > 0 ? countLine({ shown: shown.length, total: all.length }) : undefined}
      actions={isEmpty ? undefined : <MainButton action={action} main={main} />}
    >
      {isEmpty && <MainButton action={action} hint={hint} main={main} />}
      {form}
      {children}
      <ErrorLine text={eggError} onDismiss={() => setEggError(undefined)} next={() => main.current} />
      <LoadError
        what="the search of your conversations"
        error={titles.error}
        onRetry={titles.again}
        next={() => searchBox.current}
      />
      {!isEmpty && (all.length > 1 || isNarrowed) && (
        <ProjectTools
          projects={all}
          query={query}
          onQuery={setQuery}
          mode={mode}
          onMode={setMode}
          searchBox={searchBox}
          main={main}
        />
      )}
      {/* Always in the page, and empty until it has something to say: that is what a screen reader announces. */}
      <Text type="supporting" display="block" role="status" className="project-searching">
        {isSearching && 'Searching your conversations…'}
      </Text>
      {hasNoMatch && titles.isSettled && (
        <div className="session-nomatch">
          <Text type="supporting">{noMatchText(text, mode !== undefined)}</Text>
          <Button
            ref={showAll}
            variant="secondary"
            size="sm"
            label="Show all"
            onClick={() => {
              setQuery('');
              setMode(undefined);
              // The button goes with its line.
              searchBox.current?.focus();
            }}
          />
        </div>
      )}
      <ProjectCards
        projects={shown}
        activities={activities}
        acts={setEgg ? { ...acts, customizeEgg } : acts}
        last={() => showAll.current ?? main.current}
      />
      {setEgg && (
        <EggDialog
          project={customized}
          onSave={setEgg}
          onClose={() => setCustomized(undefined)}
          onLateError={setEggError}
        />
      )}
    </Page>
  );
}

const noMatchText = (query: string, inMode: boolean): string =>
  query ? `No projects match “${query}”${inMode ? ' in this mode' : ''}.` : 'No projects are in this mode.';

/** The search box and the mode chips, which narrow the cards. They go with the second project and hand on the focus. */
function ProjectTools({
  projects,
  query,
  onQuery,
  mode,
  onMode,
  searchBox,
  main,
}: {
  /** Every project of the page: what the chips count. */
  projects: readonly Project[];
  query: string;
  onQuery: (query: string) => void;
  mode?: Mode;
  onMode: (mode: Mode | undefined) => void;
  searchBox: RefObject<HTMLInputElement | null>;
  main: RefObject<HTMLButtonElement | null>;
}): ReactNode {
  const tools = useRef<HTMLDivElement>(null);
  useFocusAfter(tools, () => main.current);
  const modes = modeChoices(projects, mode ? [mode] : []);
  return (
    <div ref={tools} className="project-tools">
      <SearchBox
        label="Search projects"
        placeholder="Search projects and their conversations"
        value={query}
        onChange={onQuery}
        onClear={() => onQuery('')}
        inputRef={searchBox}
      />
      {modes.length > 0 && (
        // biome-ignore lint/a11y/useSemanticElements: a fieldset would draw a frame round three chips.
        <div className="session-filter-group" role="group" aria-label="Filter projects">
          <CountChip
            label="All"
            count={projects.length}
            isPressed={mode === undefined}
            onPress={() => onMode(undefined)}
          />
          {modes.map(({ value, label, count }) => (
            <CountChip
              key={value}
              label={label}
              count={count}
              isPressed={mode === value}
              onPress={() => onMode(mode === value ? undefined : value)}
            />
          ))}
        </div>
      )}
    </div>
  );
}

/** How often the saved conversations have changed while the page was open: what it was told of them is read again. */
function useSavedNews(saved: SavedStore): number {
  const view = useSaved(saved, RECENT_LIMIT);
  const [news, setNews] = useState(0);
  const read = useRef(view);
  useEffect(() => {
    // A change made in the app is counted at once, and its rows come after it: one piece of news, once they are there.
    if (view.rows === read.current.rows) return;
    if (isSavedNews(read.current, view)) setNews((n) => n + 1);
    read.current = view;
  }, [view]);
  return news;
}

/**
 * What the engine says of the folders at `paths`, once they are known: asked again when they change, with each `news`
 * of the saved conversations, and when the window comes back into view, where the list itself is read again too
 * (`reloadList`).
 */
function useGlances(
  request: Request,
  paths: readonly string[] | undefined,
  news: number,
  reloadList: () => void,
): Loaded<Glances | undefined> {
  // In one order whatever the page's is, so a pin that only moves a card asks nothing.
  const asked = paths && [...paths].sort();
  const load = async () => (asked ? readGlances(request, asked) : undefined);
  const glances = useLoad(load, [request, asked?.join('\n'), news]);
  const { reload } = glances;
  useBackInView(
    useCallback(() => {
      reloadList();
      reload();
    }, [reloadList, reload]),
  );
  return glances;
}

/** Why an egg was not saved: another window forgot the folder, or opened so many others that it left the list. */
const NOT_LISTED = 'This folder is no longer in your projects. Open it again, then choose its egg.';

/** Why the cards say nothing of what is in the projects, when the engine could not. */
const GLANCE_FAILED = "what's in your projects";

/**
 * The repositories cloned on the server: clone by address, which the main button opens a form for, start a conversation
 * in one, pin it, or remove it, which asks first. The list says when each was last used, by its conversations, so it is
 * read again with them.
 */
export function ProjectsPage({
  request,
  saved,
  activities,
  onOpen,
}: ProjectsPageProps & { onOpen: (cwd: string, mode: Mode) => Promise<void> }): ReactNode {
  const [cloneOpen, setCloneOpen] = useState(false);
  const [cloning, setCloning] = useState(false);
  const [error, setError] = useState<string>();
  const main = useRef<HTMLButtonElement>(null);
  const news = useSavedNews(saved);
  const list = useLoad(async () => (await request('projects.list', {})).projects, [request, news]);
  const glances = useGlances(
    request,
    list.data?.map((p) => p.path),
    news,
    list.reload,
  );
  const projects = useMemo(
    () => list.data?.map((p) => clonedProject(p, glances.data?.of.get(p.path))),
    [list.data, glances.data],
  );
  const fail = (e: Error) => setError(e.message);
  // Each action clears the error of the one before it as it starts.
  const clear = () => setError(undefined);
  const clone: Clone = (url, name, unlessTyped) => {
    clear();
    return cloneProject({
      clone: () => request('projects.clone', cloneParams(url, name)),
      setCloning,
      unlessTyped,
      shut: () => setCloneOpen(false),
      focusOpener: () => main.current?.focus(),
      reload: list.reload,
      fail,
    });
  };
  const acts: ProjectActs = {
    open: (p, mode) => {
      clear();
      return onOpen(p.path, mode).catch(fail);
    },
    remove: (p) => {
      clear();
      return request('projects.remove', { name: p.name }).then(list.reload, fail);
    },
  };
  if (!glances.data?.isOlder)
    acts.pin = (p, pinned) => {
      clear();
      // An engine older than the page, pressed before the glance could say so: that takes the item away.
      const refused = (e: Error) => (isUnread(e) && !glances.data ? glances.reload() : fail(e));
      void request('projects.pin', { name: p.name, pinned }).then(list.reload, refused);
    };
  return (
    <ProjectsView
      projects={projects}
      action={{
        label: cloning ? 'Cloning…' : 'Clone a repository',
        icon: GitFork,
        // While a clone runs its form stays, so the address typed is in view until it ends.
        onPress: () => !cloning && setCloneOpen((open) => !open),
        form: { id: CLONE_FORM_ID, isOpen: cloneOpen },
      }}
      hint="No projects yet. Clone a repository to work on it."
      form={cloneOpen && <CloneForm cloning={cloning} onClone={clone} underNest={projects?.length === 0} />}
      main={main}
      saved={saved}
      news={news}
      activities={activities}
      acts={acts}
      // One from before the pins (1.32) keeps no egg either. That of 1.32 itself can't be told apart, and refuses a save.
      setEgg={
        glances.data?.isOlder
          ? undefined
          : async (p, egg) => {
              await request('projects.egg', { name: p.name, egg: egg ?? null });
              list.reload();
            }
      }
    >
      <ErrorLine text={error} onDismiss={clear} next={() => refusedField(error) ?? main.current} />
      <LoadError what="projects" error={list.error} onRetry={list.reload} />
      <LoadError what={GLANCE_FAILED} error={glances.error} onRetry={glances.reload} />
      {!projects && !list.error && <Loading text="Loading projects…" />}
    </ProjectsView>
  );
}

/**
 * The app's Projects page: the folders opened on this computer, instead of clones on a server. Opening goes through
 * `onOpen`, the same path as every other way in, so the recent list stays current. Open a folder opens a folder the
 * list holds in the mode it was last opened in, and a folder new to the list in code mode (chosenFolderStart).
 */
export function LocalProjectsPage({
  desktop,
  request,
  saved,
  activities,
  onOpen,
}: ProjectsPageProps & {
  desktop: Pick<
    DesktopBridge,
    'recentFolders' | 'forgetFolder' | 'pinFolder' | 'setFolderEgg' | 'chooseFolder' | 'reveal'
  >;
  onOpen: (start: FolderStart) => Promise<void>;
}): ReactNode {
  const [error, setError] = useState<string>();
  const main = useRef<HTMLButtonElement>(null);
  const news = useSavedNews(saved);
  const folders = useLoad(() => desktop.recentFolders(), [desktop]);
  const glances = useGlances(
    request,
    folders.data?.map((f) => f.path),
    news,
    folders.reload,
  );
  const projects = useMemo(
    () => folders.data?.map((f) => folderProject(f, glances.data?.of.get(f.path))),
    [folders.data, glances.data],
  );
  const fail = (e: Error) => setError(e.message);
  // Each action clears the error of the one before it as it starts.
  const clear = () => setError(undefined);
  const open = (start: FolderStart) => {
    clear();
    return onOpen(start).catch(fail);
  };
  const choose = async () => {
    clear();
    const start = await chosenFolderStart(desktop).catch((e: Error) => void fail(e));
    if (start) await open(start);
  };
  const { pinFolder, setFolderEgg } = desktop;
  const acts: ProjectActs = {
    open: (p, mode) => open({ cwd: p.path, mode }),
    reveal: desktop.reveal,
    forget: (p) => {
      clear();
      void desktop.forgetFolder(p.path).then(folders.reload, fail);
    },
    ...(pinFolder && {
      pin: (p, pinned) => {
        clear();
        void pinFolder(p.path, pinned).then(folders.reload, fail);
      },
    }),
  };
  return (
    <ProjectsView
      projects={projects}
      action={{ label: 'Open a folder', icon: Folder, onPress: () => void choose() }}
      hint="No folders yet. Open a folder to work in it."
      main={main}
      saved={saved}
      news={news}
      activities={activities}
      acts={acts}
      setEgg={
        setFolderEgg &&
        (async (p, egg) => {
          if (!(await setFolderEgg(p.path, egg ?? null))) throw new Error(NOT_LISTED);
          folders.reload();
        })
      }
    >
      <ErrorLine text={error} onDismiss={clear} next={() => main.current} />
      <LoadError what="folders" error={folders.error} onRetry={folders.reload} />
      <LoadError what={GLANCE_FAILED} error={glances.error} onRetry={glances.reload} />
      {!folders.data && !folders.error && <Loading text="Loading folders…" />}
    </ProjectsView>
  );
}
