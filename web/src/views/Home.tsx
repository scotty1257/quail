import { Button } from '@astryxdesign/core/Button';
import { Icon } from '@astryxdesign/core/Icon';
import { IconButton } from '@astryxdesign/core/IconButton';
import { Selector } from '@astryxdesign/core/Selector';
import { Text } from '@astryxdesign/core/Text';
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { nameInOneLine } from '../../../src/util/text';
import { type DesktopBridge, desktopBridge, type RecentFolder } from '../desktop';
import { type Draft, setDraft, suggest } from '../draft';
import { messageBox } from '../focus';
import { greetingLine, readGreetingName, writeGreetingName } from '../greeting';
import { useHomeBackground } from '../homebackground';
import { readHomeStart, rememberedFolder } from '../homestart';
import { Terminal as TerminalIcon } from '../icons';
import {
  chosenModel,
  modelLabel,
  modelTip,
  modelToOpen,
  offeredPick,
  readPickedModel,
  writePickedModel,
} from '../modelpicker';
import { MODES, type Mode, pickMode, projectFor, shownMode, showsProject } from '../pickers';
import type { StatusLine, ThinkLevel } from '../store';
import { carryHomeTerminal, HOME_TERMINAL, homeTerminalFolder, setHomeFolder, whenReported } from '../terminal/home';
import { liveTerminals, toggleTerminal } from '../terminal/live';
import { subscribeTerminal, terminalOpen } from '../terminal/pane';
import { browserStorage } from '../theme';
import { forgetHomeUnsent } from '../unsent';
import { useGreeting } from '../useGreeting';
import { startTalkIn } from '../voice/talkstart';
import { SuggestionChips } from './Brand';
import { Composer } from './Composer';
import { FolderPath } from './FolderPath';
import { HomeBird } from './HomeBird';
import { HomeMeadow } from './HomeMeadow';
import { ModelPicker, useModels } from './ModelPicker';
import { ErrorLine, LoadError, Loading, type Request, useLoad, usePending } from './page';
import { SideRow } from './SideRow';
import { useStart, useStartPlace } from './StartQuail';
import { TerminalPane, TerminalWaiting } from './Terminal';
import { ThinkMenu } from './ThinkMenu';
import { TalkButton } from './Voice';

/** A conversation's kind, defined beside the pickers' logic; named here too for the modules that start one. */
export type { Mode };

/** What a new conversation opens with: its folder, its mode, and whether its first turn is today's briefing. */
export interface StartOptions {
  cwd: string;
  mode: Mode;
  /** The model to open on; left out for the mode's own default. */
  model?: string;
  today?: boolean;
  /** Open the folder's latest conversation instead of a new one (the app's Projects page). */
  continue?: boolean;
  /** The folder is the server's first root because none was chosen, so the app does not list it as recent. */
  fromRoot?: boolean;
}

/**
 * What home hands the conversation it opens, for that conversation's composer: the first message, marked to send, or
 * what was left unsent in home's box when today's briefing opened.
 */
export type Handover = Draft & {
  /** Open with Talk on: home's Talk button started this conversation. */
  talk?: boolean;
};

/** What home's Talk button hands the conversation it opens: Talk on, and the box's text, if any, left unsent. */
export function talkHandover(left: Handover | undefined): Handover {
  return { ...(left ?? { text: '', images: [], send: false }), talk: true };
}

/** What is left in home's box, to carry into a conversation it opens; nothing when the box is empty. */
export function leftover(text: string, images: string[]): Handover | undefined {
  if (!text.trim() && !images.length) return undefined;
  return { text, images, send: false };
}

interface HomeData {
  roots: string[];
  projects: { name: string; path: string }[];
  /** What to call the owner, for the greeting; none when config.toml has no userName. */
  userName?: string;
}

/**
 * What home needs from the engine: the server's folders (session.live's roots, the fallback when no project is
 * chosen) and the projects for the picker. The conversations it lists are left to the sidebar and Conversations page.
 */
export async function loadHome(request: Request): Promise<HomeData> {
  const [live, projects] = await Promise.all([request('session.live', {}), request('projects.list', {})]);
  return { roots: live.roots, projects: projects.projects, userName: live.userName };
}

/**
 * The folder a conversation started from home opens in: the chosen project, else the server's first folder. When
 * there is none yet, the sentence that says why and what to do: the composer shows it and keeps the owner's text.
 */
export function startFolder(
  project: string,
  roots: string[] | undefined,
  loadFailed = false,
): { cwd: string } | { error: string } {
  if (!roots) {
    return {
      error: loadFailed
        ? "The page didn't finish loading. Press Retry, then send again."
        : 'Quail is still loading. Send again in a moment.',
    };
  }
  const cwd = project || roots[0];
  return cwd ? { cwd } : { error: 'The server has no folder to work in. Check QUAIL_PROJECTS_DIR.' };
}

/** The parts of starting a conversation from home, which main.tsx wires to the store and the router. */
export interface StartSteps {
  /** Opens the conversation and resolves with its id. */
  open: (o: StartOptions) => Promise<string>;
  /** Shows the conversation in place of home, resolving once home has left the screen. */
  show: (sessionId: string) => void | Promise<void>;
}

/**
 * Opens a conversation, leaves `handover` for its composer, then shows it. Home sends nothing itself: the
 * conversation's composer sends a first message when it mounts, which is no earlier than the conversation listens for
 * the effects a command asks for (/settings), and a failed send stays in that composer with its own error line. This
 * rejects only when the conversation did not open, so home's composer puts the text back and says why. It is done
 * only once home is gone: let go of a moment sooner, home's composer lit up again as it left.
 */
export async function startConversation(steps: StartSteps, o: StartOptions, handover?: Handover): Promise<void> {
  const sessionId = await steps.open(o);
  // Before home leaves the screen, so its pane lets go of a terminal that is no longer its own.
  carryHomeTerminal(sessionId, o.cwd);
  if (handover?.talk) startTalkIn(sessionId);
  if (handover && (handover.send || handover.text.trim() || handover.images.length)) {
    setDraft(handover.text, sessionId, { send: handover.send, images: handover.images });
    // A send emptied the box itself, so what it holds by now is newer; what was only carried over may be there still.
    if (!handover.send) forgetHomeUnsent(handover.text);
  }
  await steps.show(sessionId);
}

/** The project picker's value for its last entry, which opens the native folder dialog instead of choosing a folder. */
export const CHOOSE_FOLDER = '\0choose-folder';

/** The last segment of a folder's path, which names it in a list; the full path is its hint. */
export function folderName(path: string): string {
  return nameInOneLine(path.split('/').filter(Boolean).pop() ?? path);
}

/** The app's folder picker: the recent folders by name with the path as the hint, then Choose folder…. */
export function folderChoices(recent: Pick<RecentFolder, 'path'>[]) {
  return [
    ...recent.map((f) => ({ value: f.path, label: folderName(f.path), description: <FolderPath path={f.path} /> })),
    { value: CHOOSE_FOLDER, label: 'Choose folder…' },
  ];
}

/**
 * The Thinking menu's state on home: the level a conversation started now would have, and `pick` to change it. The
 * level is the model's, saved by the engine as `/think` saves it, so home keeps none of its own. Undefined until the
 * engine says (it knows a hosted model's levels once it has read the model list, so `model` waits for that), and when
 * it can't: the menu is left out then.
 */
function useThinking(
  request: Request,
  model: string | undefined,
  mode: Mode,
): { status?: Pick<StatusLine, 'think' | 'thinkLevels'>; pick: (level: ThinkLevel) => Promise<void> } {
  const { data, error, reload } = useLoad(
    async () => (model ? await request('thinking.get', { model, mode }) : undefined),
    [request, model, mode],
  );
  const pick = async (level: ThinkLevel) => {
    if (!model) return;
    await request('thinking.set', { model, mode, level });
    reload();
  };
  return { status: error === undefined ? data : undefined, pick };
}

/**
 * Where a visit starts, like a chat app's start screen: the bird and a greeting over the composer, in a column
 * centred in the main area with its contents on the column's left edge. The top right corner is empty: the egg that
 * stands there in a conversation, beside the context meter and Share, would be alone here. The greeting, with the
 * owner's name, is another each visit and holds while the page is open (useGreeting); the bird chirps when it is pointed at (HomeBird).
 * The first line sent opens a conversation (on the model picked last, and in the mode picked in the composer's footer, and for
 * Code and Work in the project) and goes to it as its first turn. A suggested prompt only fills the composer, and the
 * prompts follow the Mode picker; today's briefing opens a chat of its own. Behind it all is the meadow (HomeMeadow),
 * unless Settings has the home background off.
 */
export function HomePage({
  request,
  onStart,
  desktop,
  startMode,
  voice = false,
  titleOf = () => undefined,
}: {
  request: Request;
  onStart: (o: StartOptions, handover?: Handover) => Promise<void>;
  /** In the desktop app: the picker lists recent folders and the folder dialog, not the server's projects. */
  desktop?: Pick<DesktopBridge, 'recentFolders' | 'chooseFolder'>;
  /** The mode the picker starts on, with no folder; without it, home opens on the last start (readHomeStart). */
  startMode?: Mode;
  /** The engine offers voice: the composer has its mic button, and a Talk button that opens a conversation in Talk. */
  voice?: boolean;
  /** The title of a conversation this window opened, for home's terminal to say where the others are. */
  titleOf?: (sessionId: string) => string | null | undefined;
}): ReactNode {
  const [last] = useState(() => (startMode ? { mode: startMode } : readHomeStart(browserStorage())));
  const [mode, setMode] = useState<Mode>(last.mode);
  // Home's own bird and greeting say how quail is starting, so nothing stands in the corner.
  useStartPlace();
  const start = useStart();
  const opening = useGreeting();
  // The folder picked on this page ('' for none); until one is, the last start's shows (below).
  const [pickedProject, setProject] = useState<string>();
  // The model: the one the owner picked last (here or in a conversation), whatever the mode, until they pick
  // another; the mode's default, which follows the Mode picker, only before any pick or once the pick is gone.
  const [remembered, setRemembered] = useState(() => readPickedModel(browserStorage()));
  const [pickingModel, setPickingModel] = useState(false);
  const modelButton = useRef<HTMLButtonElement>(null);
  const terminalButton = useRef<HTMLButtonElement>(null);
  const models = useModels(request, { open: pickingModel, eager: true });
  const pickedModel = offeredPick(remembered, models.data?.models);
  const model = chosenModel(mode, models.data?.defaults, pickedModel);
  const modelName = modelLabel(models.data?.models, model);
  const thinking = useThinking(request, models.data && model, mode);
  const [error, setError] = useState<string>();
  const loaded = useLoad(() => loadHome(request), []);
  const data = loaded.data;
  // The name greeted last holds until the engine answers, so the greeting doesn't change as home loads.
  const [lastName] = useState(() => readGreetingName(browserStorage()));
  const name = data ? data.userName : lastName;
  useEffect(() => {
    if (data) writeGreetingName(data.userName, browserStorage());
  }, [data]);
  const recent = useLoad(async () => (desktop ? await desktop.recentFolders() : []), []);
  // Folders picked in the dialog that are not in the recent list yet, newest first.
  const [picked, setPicked] = useState<string[]>([]);
  const recentPaths = recent.data?.map((f) => f.path) ?? [];
  // The last start's folder holds only while the picker still offers it; a folder deleted since falls back to none.
  const lastCwd = showsProject(last.mode) ? last.cwd : undefined;
  const offered = desktop ? recent.data?.map((f) => f.path) : data?.projects.map((p) => p.path);
  const lastFolder =
    pickedProject === undefined && lastCwd
      ? rememberedFolder(lastCwd, offered, (desktop ? recent.error : loaded.error) !== undefined)
      : 'gone';
  // Shown while the list loads, so the picker doesn't blink, but nothing opens in it before it is known to be there.
  const unchecked = lastFolder === 'unknown' ? lastCwd : undefined;
  const project = pickedProject ?? (lastFolder === 'gone' ? '' : (lastCwd ?? ''));
  const listed = [...picked.filter((p) => !recentPaths.includes(p)), ...recentPaths];
  const folders = unchecked ? [unchecked, ...listed] : listed;
  const choose = async (value: string) => {
    if (value !== CHOOSE_FOLDER) return setProject(value);
    const path = await desktop?.chooseFolder();
    if (!path) return;
    setPicked((now) => [path, ...now.filter((p) => p !== path)]);
    setProject(path);
  };
  // A chat or a question has no project: leaving Code and Work drops the one chosen, with its picker.
  const chooseMode = (next: Mode) => {
    const picked = pickMode({ mode, project }, next);
    setMode(picked.mode);
    if (picked.project !== project) setProject(picked.project);
  };
  const [starting, run] = usePending();
  const hasMeadow = useHomeBackground();
  const connection = useMemo(() => ({ request }), [request]);
  const folder = (chosen: string) =>
    chosen && chosen === unchecked
      ? startFolder('', undefined)
      : startFolder(chosen, data?.roots, loaded.error !== undefined);
  // What is in the box now, carried into today's briefing so nothing typed here is lost when the page moves on.
  const box = useRef<{ text: string; images: string[] }>({ text: '', images: [] });
  const onDraftChange = useCallback((text: string, images: string[]) => {
    box.current = { text, images };
  }, []);

  // A rejection here puts the text back in the composer and shows the sentence above it. While a start is pending
  // the composer is held, so this is not called again until the conversation opens or fails to.
  const send = async (text: string, images: string[]) => {
    const chosen = projectFor({ mode, project });
    const where = folder(chosen);
    if ('error' in where) throw new Error(where.error);
    const started = await run(async () => {
      const opensOn = modelToOpen(mode, models.data?.defaults, pickedModel);
      const options = { cwd: where.cwd, mode, fromRoot: !chosen, ...(opensOn ? { model: opensOn } : {}) };
      await onStart(options, { text, images, send: true });
      return true;
    });
    if (!started) throw new Error('A conversation is already starting. Send this once it opens.');
  };
  // Today's briefing is the first chip: a chat in the first folder, as `quail today` runs it, on the picked model
  // like every other start. The Mode and Project pickers belong to the line typed in the box.
  const briefing = () => {
    const where = folder('');
    if ('error' in where) return setError(where.error);
    const carried = leftover(box.current.text, box.current.images);
    const opensOn = modelToOpen('chat', models.data?.defaults, pickedModel);
    const options = { cwd: where.cwd, mode: 'chat' as const, today: true, fromRoot: true };
    run(() => onStart({ ...options, ...(opensOn ? { model: opensOn } : {}) }, carried)).catch((e: Error) =>
      setError(e.message),
    );
  };

  // Talk runs in a conversation, so home's Talk button opens one, as a send would, and that conversation turns Talk
  // on. What is in the box goes along unsent.
  const talk = () => {
    const chosen = projectFor({ mode, project });
    const where = folder(chosen);
    if ('error' in where) return setError(where.error);
    const opensOn = modelToOpen(mode, models.data?.defaults, pickedModel);
    const options = { cwd: where.cwd, mode, fromRoot: !chosen, ...(opensOn ? { model: opensOn } : {}) };
    const carried = talkHandover(leftover(box.current.text, box.current.images));
    run(() => onStart(options, carried)).catch((e: Error) => setError(e.message));
  };

  // The Quail app's terminal, on home as in a conversation: it opens in the folder a conversation started now would
  // use, and moves into that conversation when the first message starts it (startConversation). quail web has none.
  const shell = desktopBridge()?.terminal;
  const terminalShown = useSyncExternalStore(
    subscribeTerminal,
    () => terminalOpen(HOME_TERMINAL),
    () => terminalOpen(HOME_TERMINAL),
  );
  const terminalWhere =
    unchecked && showsProject(mode)
      ? homeTerminalFolder({ mode, project: '' }, undefined)
      : homeTerminalFolder({ mode, project }, data?.roots, loaded.error !== undefined);
  const terminalCwd = 'cwd' in terminalWhere ? terminalWhere.cwd : undefined;
  // A shell left running here shows at once on the way back, before home knows its folders again.
  const paneCwd = terminalCwd ?? liveTerminals.get(HOME_TERMINAL)?.cwd;
  useEffect(() => {
    if (!shell) return;
    setHomeFolder(terminalCwd);
    return () => setHomeFolder(undefined);
  }, [shell, terminalCwd]);
  useEffect(() => {
    if (!shell) return;
    return desktopBridge()?.onCommand((c) => {
      if (c.kind === 'toggleTerminal') void toggleTerminal(HOME_TERMINAL);
    });
  }, [shell]);

  // Mode, Project, Model, then Thinking: the mode decides the model's default, and the model the levels there are.
  const pickers = (
    <>
      <Selector
        label="Mode"
        isLabelHidden
        size="sm"
        variant="ghost"
        controlClassName="composer-pick mode-pick"
        value={mode}
        onChange={(v) => v && chooseMode(v as Mode)}
        options={MODES}
      />
      {showsProject(mode) && (
        <Selector
          label="Project"
          isLabelHidden
          size="sm"
          variant="ghost"
          controlClassName="composer-pick"
          value={project}
          onChange={(v) =>
            desktop ? void choose(v ?? '').catch((e: Error) => setError(e.message)) : setProject(v ?? '')
          }
          options={[
            { value: '', label: 'No project' },
            ...(desktop
              ? folderChoices(folders.map((path) => ({ path })))
              : (data?.projects.map((p) => ({ value: p.path, label: p.name })) ??
                (unchecked ? [{ value: unchecked, label: folderName(unchecked) }] : []))),
          ]}
        />
      )}
      {showsProject(mode) && !data && !loaded.error && <Loading text="Loading projects…" />}
      <Button
        className="home-model composer-pick"
        variant="ghost"
        size="sm"
        label={model ? `Model: ${modelName}` : 'Model'}
        // The button shows the short name; the full id the model is routed on is here.
        tooltip={modelTip(model)}
        endContent={<Icon icon="chevronDown" size="sm" />}
        // The model menu opens at this button and owns its toggle, so it has no click handler of its own.
        ref={modelButton}
      >
        <span className="home-model-name">{modelName}</span>
      </Button>
      {thinking.status && (
        <ThinkMenu
          status={{ ...thinking.status, busy: false }}
          onPick={(level) => void thinking.pick(level).catch((e: Error) => setError(e.message))}
        />
      )}
      {shell && (
        <IconButton
          className="composer-pick"
          size="sm"
          variant="ghost"
          label={terminalShown ? 'Hide the terminal' : 'Show the terminal'}
          tooltip={terminalShown ? 'Hide the terminal (⌃`)' : 'Show the terminal (⌃`)'}
          icon={<Icon icon={TerminalIcon} />}
          ref={terminalButton}
          onClick={() => void toggleTerminal(HOME_TERMINAL)}
        />
      )}
    </>
  );

  // In a browser the bubble beside the bird offers Try now, so there it stays awake once the connection dropped.
  const asleep = start.view === 'starting' || (start.view === 'again' && start.client === 'desktop');
  const page = (
    <div className="home-stage">
      {hasMeadow && <HomeMeadow sending={starting} asleep={asleep} />}
      <div className="home" data-mode={shownMode(mode)} data-asleep={asleep || undefined}>
        <h1 className="sr-only">New conversation</h1>
        <HomeBird asleep={asleep} />
        <Text as="p" type="display-3" className="home-greeting">
          {start.words && start.view !== 'back' ? start.words.greeting : greetingLine(opening, name)}
        </Text>
        <div className="home-compose">
          <ErrorLine text={error} onDismiss={() => setError(undefined)} />
          <LoadError what="projects" error={loaded.error} onRetry={loaded.reload} next={messageBox} />
          <LoadError what="recent folders" error={recent.error} onRetry={recent.reload} next={messageBox} />
          <ModelPicker
            open={pickingModel}
            onClose={() => setPickingModel(false)}
            onOpen={() => setPickingModel(true)}
            anchorRef={modelButton}
            loaded={models}
            current={model}
            onPick={(id) => {
              writePickedModel(browserStorage(), id);
              setRemembered(id);
              setPickingModel(false);
            }}
          />
          <Composer
            connection={connection}
            onSend={send}
            onError={setError}
            footer={pickers}
            held={starting}
            onDraftChange={onDraftChange}
            voice={voice}
            talk={<TalkButton on={false} onToggle={talk} />}
          />
        </div>
        <SuggestionChips mode={mode} disabled={!data || starting} onPick={suggest} onBriefing={briefing} />
      </div>
    </div>
  );
  if (!shell) return page;
  // The pane stands beside home as it does beside a transcript, in SideRow's column; home keeps its place in the row.
  const pane =
    paneCwd === undefined ? (
      <TerminalWaiting
        key="terminal"
        text={'waiting' in terminalWhere ? terminalWhere.waiting : ''}
        owner={HOME_TERMINAL}
        focusAfter={() => terminalButton.current}
      />
    ) : (
      <TerminalPane
        key="terminal"
        terminal={shell}
        cwd={paneCwd}
        owner={HOME_TERMINAL}
        before={whenReported}
        focusAfter={() => terminalButton.current}
        titleOf={titleOf}
      />
    );
  return <SideRow chat={page} side={terminalShown ? pane : undefined} />;
}
