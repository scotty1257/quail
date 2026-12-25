import { Badge } from '@astryxdesign/core/Badge';
import { Button } from '@astryxdesign/core/Button';
import { List, ListItem } from '@astryxdesign/core/List';
import { Text } from '@astryxdesign/core/Text';
import { TextInput } from '@astryxdesign/core/TextInput';
import { type ReactNode, type RefObject, useRef, useState } from 'react';
import type { ProjectRow } from '../../../src/engine/protocol/results';
import { nameInOneLine } from '../../../src/util/text';
import type { DesktopBridge, RecentFolder } from '../desktop';
import { useFocusAfterRow } from '../focus';
import { rowAction, rowSubjects } from '../rowname';
import { Confirm, useConfirmedDelete } from './Confirm';
import { FolderPath } from './FolderPath';
import { folderName } from './Home';
import { NestAction } from './Nest';
import {
  ErrorLine,
  LoadError,
  Loading,
  Page,
  type Request,
  ResultLine,
  useLoad,
  usePending,
  useTypedSince,
} from './page';

/** projects.clone's params: the address, and a folder name only when one was given. */
export function cloneParams(url: string, name: string): { url: string; name?: string } {
  return name.trim() ? { url: url.trim(), name: name.trim() } : { url: url.trim() };
}

/** The modes a cloned project opens in: the two that work in a project. */
type ProjectMode = 'code' | 'work';

/**
 * A project row's open buttons, in order: each one's label and the mode it starts, kept together so a button cannot
 * start a mode other than the one it names. While one opens (`openingIn`), that one says so.
 */
export function projectOpenActions(openingIn?: ProjectMode): { mode: ProjectMode; label: string }[] {
  return (['code', 'work'] as const).map((mode) => ({
    mode,
    label: openingIn === mode ? 'Opening…' : `Open in ${mode} mode`,
  }));
}

/** One cloned repository: open it in code mode or in work mode, or remove the clone after asking. */
export function ProjectItem({
  project,
  onOpen,
  onRemove,
  eggRef,
  startConfirming = false,
}: {
  project: ProjectRow;
  /** The page's egg, which takes the focus when the last clone is removed. */
  eggRef?: RefObject<HTMLButtonElement | null>;
  startConfirming?: boolean;
  /** Starts a conversation in the clone, in the mode asked for; the row's name opens it in code mode. */
  onOpen: (mode: ProjectMode) => Promise<void>;
  onRemove: () => Promise<void>;
}) {
  const row = useRef<HTMLLIElement>(null);
  useFocusAfterRow(row, () => eggRef?.current);
  // The page says why a removal was refused, over the list, and the question stays for another try.
  const removal = useConfirmedDelete(
    onRemove,
    () => {},
    () => {},
    startConfirming,
  );
  const [opening, runOpen] = usePending();
  // Which button was pressed, so that one says Opening… while both wait.
  const [openingIn, setOpeningIn] = useState<ProjectMode>('code');
  const open = (mode: ProjectMode) => {
    if (!opening) setOpeningIn(mode);
    void runOpen(() => onOpen(mode));
  };
  return (
    <ListItem
      ref={row}
      className="project-row"
      data-row="project"
      label={
        <button type="button" className="row-title" disabled={opening} onClick={() => open('code')}>
          {project.name}
        </button>
      }
      description={
        <Text type="supporting">
          {nameInOneLine(project.branch)} {project.dirty && <Badge variant="warning" label="Uncommitted changes" />}
        </Text>
      }
      endContent={
        removal.confirming ? (
          <Confirm
            question="Remove the clone from the server?"
            action="Remove"
            doing="Removing…"
            subject={project.name}
            confirm={removal}
          />
        ) : (
          <span className="row-actions">
            {projectOpenActions(opening ? openingIn : undefined).map((action) => (
              <Button
                key={action.mode}
                variant="ghost"
                label={action.label}
                aria-label={rowAction(action.label, project.name)}
                isDisabled={opening}
                onClick={() => open(action.mode)}
              />
            ))}
            <Button
              ref={removal.askRef}
              variant="destructive"
              label="Remove"
              aria-label={rowAction('Remove', project.name)}
              onClick={removal.ask}
            />
          </span>
        )
      }
    />
  );
}

/** The id of the clone form, which the page's egg opens and shuts. A page has one. */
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
 * since pressing the egg was a request to type one. What was typed stays while a clone runs and after one fails; a
 * clone that works shuts the form, unless more was typed in it meanwhile.
 */
function CloneForm({ cloning, onClone }: { cloning: boolean; onClone: Clone }): ReactNode {
  const [url, setUrl] = useState('');
  const [name, setName] = useState('');
  const { typedSince, sent } = useTypedSince(JSON.stringify([url, name]));
  return (
    <form
      id={CLONE_FORM_ID}
      className="inline-form nest-form"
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
  /** Puts the keyboard's focus on the egg. */
  focusEgg: () => void;
  reload: () => void;
  fail: (e: Error) => void;
}

/**
 * Clones a repository. When it works the form shuts, and the focus goes back to the egg that opened it: the field or
 * button that had the focus is gone with the form, and a focus left on nothing starts the next Tab from the top of
 * the page. A form that was typed in meanwhile stays, and so does the focus. Then the list reloads, where the new row
 * is the answer. When it fails the form stays as it was, with the reason over the list.
 */
export async function cloneProject(steps: CloneSteps): Promise<void> {
  steps.setCloning(true);
  try {
    await steps.clone();
    steps.unlessTyped(() => {
      steps.shut();
      steps.focusEgg();
    });
    steps.reload();
  } catch (e) {
    steps.fail(e as Error);
  } finally {
    steps.setCloning(false);
  }
}

/**
 * The browser's Projects page once it knows what to show: the egg in the nest, which opens and shuts the clone form
 * under it, then the page's own messages (`children`), then the clones. `projects` is undefined while they load; with
 * none, the nest says so between the drawing and its words, so the reason comes before the action.
 * While a clone runs the egg says so and does not shut the form, so the address typed stays in view until it ends.
 */
export function ProjectsView({
  projects,
  cloneOpen,
  onToggleClone,
  cloning,
  onClone,
  onOpen,
  onRemove,
  eggRef,
  children,
}: {
  projects?: ProjectRow[];
  cloneOpen: boolean;
  onToggleClone: () => void;
  cloning: boolean;
  onClone: Clone;
  onOpen: (project: ProjectRow, mode: ProjectMode) => Promise<void>;
  onRemove: (project: ProjectRow) => Promise<void>;
  eggRef?: RefObject<HTMLButtonElement | null>;
  children?: ReactNode;
}): ReactNode {
  return (
    <>
      <NestAction
        label={cloning ? 'Cloning…' : 'Clone a repository'}
        hint={projects?.length === 0 ? 'No projects yet. Clone a repository to work on it.' : undefined}
        onPress={() => !cloning && onToggleClone()}
        controls={CLONE_FORM_ID}
        expanded={cloneOpen}
        buttonRef={eggRef}
      />
      {cloneOpen && <CloneForm cloning={cloning} onClone={onClone} />}
      {children}
      <List hasDividers>
        {projects?.map((p) => (
          <ProjectItem
            key={p.name}
            project={p}
            eggRef={eggRef}
            onOpen={(mode) => onOpen(p, mode)}
            onRemove={() => onRemove(p)}
          />
        ))}
      </List>
    </>
  );
}

/**
 * The repositories cloned on the server: clone by URL (the egg in the nest opens the form), open one in code or work
 * mode, remove (which asks first).
 */
export function ProjectsPage({
  request,
  onOpen,
}: {
  request: Request;
  onOpen: (cwd: string, mode: ProjectMode) => Promise<void>;
}): ReactNode {
  const [cloneOpen, setCloneOpen] = useState(false);
  const [cloning, setCloning] = useState(false);
  const [error, setError] = useState<string>();
  const egg = useRef<HTMLButtonElement>(null);
  const projects = useLoad(async () => (await request('projects.list', {})).projects, []);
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
      focusEgg: () => egg.current?.focus(),
      reload: projects.reload,
      fail,
    });
  };
  return (
    <Page title="Projects" page="projects" width="wide">
      <ProjectsView
        projects={projects.data}
        cloneOpen={cloneOpen}
        onToggleClone={() => setCloneOpen((open) => !open)}
        cloning={cloning}
        onClone={clone}
        onOpen={(p, mode) => {
          clear();
          return onOpen(p.path, mode).catch(fail);
        }}
        onRemove={(p) => {
          clear();
          return request('projects.remove', { name: p.name }).then(projects.reload, fail);
        }}
        eggRef={egg}
      >
        <ErrorLine text={error} onDismiss={clear} next={() => refusedField(error) ?? egg.current} />
        <LoadError what="projects" error={projects.error} onRetry={projects.reload} />
        {!projects.data && !projects.error && <Loading text="Loading projects…" />}
      </ProjectsView>
    </Page>
  );
}

/** What a conversation in a folder from the app's Projects page opens with. */
export interface FolderStart {
  cwd: string;
  mode: RecentFolder['mode'];
  /** Open the folder's latest conversation instead of a new one. */
  continue?: boolean;
}

/**
 * What Open and Continue start for a recent folder: a conversation in the mode it was last opened in, as Open Recent
 * does, rather than always code.
 */
export function folderStart(folder: RecentFolder, o: { continue?: boolean }): FolderStart {
  return { cwd: folder.path, mode: folder.mode, ...(o.continue ? { continue: true } : {}) };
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

/**
 * One folder opened in the app: open it, continue its latest conversation, reveal it in Finder or forget it. The mode
 * before the path is the one Open and Continue use.
 */
function LocalFolderItem({
  folder,
  eggRef,
  subject,
  onOpen,
  onReveal,
  onForget,
}: {
  folder: RecentFolder;
  /** The page's egg, which takes the focus when the last folder is forgotten. */
  eggRef?: RefObject<HTMLButtonElement | null>;
  /** What its buttons say it is about: the folder's name, with its path when another has the same (rowSubjects). */
  subject: string;
  onOpen: (o: { continue?: boolean }) => Promise<void>;
  onReveal: () => void;
  onForget: () => Promise<void>;
}) {
  const row = useRef<HTMLLIElement>(null);
  useFocusAfterRow(row, () => eggRef?.current);
  const [opening, run] = usePending();
  const open = (o: { continue?: boolean }) => void run(() => onOpen(o));
  return (
    <ListItem
      ref={row}
      data-row="folder"
      label={
        <button type="button" className="row-title" disabled={opening} onClick={() => open({})}>
          {folderName(folder.path)}
        </button>
      }
      description={
        <Text type="supporting">
          {folder.mode} · <FolderPath path={folder.path} />
        </Text>
      }
      endContent={
        <span className="row-actions">
          <Button
            variant="ghost"
            label="Open"
            aria-label={rowAction('Open', subject)}
            isDisabled={opening}
            onClick={() => open({})}
          />
          <Button
            variant="ghost"
            label="Continue"
            aria-label={rowAction('Continue', subject)}
            isDisabled={opening}
            onClick={() => open({ continue: true })}
          />
          <Button
            variant="ghost"
            label="Reveal in Finder"
            aria-label={rowAction('Reveal in Finder', subject)}
            onClick={onReveal}
          />
          <Button
            variant="ghost"
            label="Forget"
            aria-label={rowAction('Forget', subject)}
            onClick={() => void onForget()}
          />
        </span>
      }
    />
  );
}

/**
 * The egg in the nest, which picks a folder in the native dialog, and the recent folders under it: what the app's
 * Projects page shows once they are loaded. With none, the nest says so between the drawing and its words.
 */
export function LocalProjectsView({
  folders,
  onOpen,
  onChoose,
  onReveal,
  onForget,
  eggRef,
}: {
  folders: RecentFolder[];
  onOpen: (start: FolderStart) => Promise<void>;
  onChoose: () => Promise<void>;
  onReveal: (path: string) => void;
  onForget: (path: string) => Promise<void>;
  eggRef?: RefObject<HTMLButtonElement | null>;
}): ReactNode {
  const subjects = rowSubjects(folders.map((f) => ({ name: folderName(f.path), more: f.path })));
  return (
    <>
      <NestAction
        buttonRef={eggRef}
        label="Open a folder"
        hint={folders.length === 0 ? 'No folders yet. Open a folder to work in it.' : undefined}
        onPress={() => void onChoose()}
      />
      <List hasDividers>
        {folders.map((f, i) => (
          <LocalFolderItem
            key={f.path}
            folder={f}
            eggRef={eggRef}
            subject={subjects[i]}
            onOpen={(o) => onOpen(folderStart(f, o))}
            onReveal={() => onReveal(f.path)}
            onForget={() => onForget(f.path)}
          />
        ))}
      </List>
    </>
  );
}

/**
 * The app's Projects page: the folders opened on this computer, instead of clones on a server. Opening goes through
 * `onOpen`, the same path as every other way in, so the recent list stays current. Open a folder opens a folder the
 * list holds in the mode it was last opened in, and a folder new to the list in code mode (chosenFolderStart).
 */
export function LocalProjectsPage({
  desktop,
  onOpen,
}: {
  desktop: Pick<DesktopBridge, 'recentFolders' | 'forgetFolder' | 'chooseFolder' | 'reveal'>;
  onOpen: (start: FolderStart) => Promise<void>;
}): ReactNode {
  const [error, setError] = useState<string>();
  const egg = useRef<HTMLButtonElement>(null);
  const folders = useLoad(() => desktop.recentFolders(), []);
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
  return (
    <Page title="Projects" page="projects" width="wide">
      <ErrorLine text={error} onDismiss={clear} next={() => egg.current} />
      <LoadError what="folders" error={folders.error} onRetry={folders.reload} />
      {!folders.data && !folders.error && <Loading text="Loading folders…" />}
      {folders.data && (
        <LocalProjectsView
          folders={folders.data}
          onOpen={open}
          onChoose={choose}
          onReveal={desktop.reveal}
          onForget={(path) => {
            clear();
            return desktop.forgetFolder(path).then(folders.reload, fail);
          }}
          eggRef={egg}
        />
      )}
    </Page>
  );
}
