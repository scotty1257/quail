import { Button } from '@astryxdesign/core/Button';
import { Icon } from '@astryxdesign/core/Icon';
import { Selector } from '@astryxdesign/core/Selector';
import { Text } from '@astryxdesign/core/Text';
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { DesktopBridge, RecentFolder } from '../desktop';
import { type Draft, setDraft } from '../draft';
import { greeting, readLastGreeting, writeLastGreeting } from '../greeting';
import { chosenModel, modelLabel, modelToOpen, pickFor } from '../modelpicker';
import { MODES, type Mode, pickMode, projectFor, showsProject } from '../pickers';
import { browserStorage } from '../theme';
import { ChatCorner } from './Bird';
import { Suggestions } from './Brand';
import { Composer } from './Composer';
import { HomeBird } from './HomeBird';
import { ModelPicker, useModels } from './ModelPicker';
import { ErrorLine, LoadError, Loading, type Request, useLoad, usePending } from './page';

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
export type Handover = Draft;

/** What is left in home's box, to carry into a conversation it opens; nothing when the box is empty. */
export function leftover(text: string, images: string[]): Handover | undefined {
  if (!text.trim() && !images.length) return undefined;
  return { text, images, send: false };
}

interface HomeData {
  roots: string[];
  projects: { name: string; path: string }[];
}

/**
 * What home needs from the engine: the server's folders (session.live's roots, the fallback when no project is
 * chosen) and the projects for the picker. The conversations it lists are left to the sidebar and Conversations page.
 */
export async function loadHome(request: Request): Promise<HomeData> {
  const [live, projects] = await Promise.all([request('session.live', {}), request('projects.list', {})]);
  return { roots: live.roots as string[], projects: projects.projects as HomeData['projects'] };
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
  /** Shows the conversation in place of home. */
  show: (sessionId: string) => void;
}

/**
 * Opens a conversation, leaves `handover` for its composer, then shows it. Home sends nothing itself: the
 * conversation's composer sends a first message when it mounts, which is no earlier than the conversation listens for
 * the effects a command asks for (/settings), and a failed send stays in that composer with its own error line. This
 * rejects only when the conversation did not open, so home's composer puts the text back and says why.
 */
export async function startConversation(steps: StartSteps, o: StartOptions, handover?: Handover): Promise<void> {
  const sessionId = await steps.open(o);
  if (handover) setDraft(handover.text, sessionId, { send: handover.send, images: handover.images });
  steps.show(sessionId);
}

/**
 * The greeting for this visit: one for the hour, and not the one this browser showed last. Outside a page (a test,
 * a server render) nothing is remembered, and touching localStorage in Node would only raise a warning.
 */
function openingGreeting(): { index: number; text: string } {
  const last = typeof document === 'undefined' ? undefined : readLastGreeting(browserStorage());
  return greeting(new Date(), last);
}

/** The project picker's value for its last entry, which opens the native folder dialog instead of choosing a folder. */
export const CHOOSE_FOLDER = '\0choose-folder';

/** The last segment of a folder's path, which names it in a list; the full path is its hint. */
export function folderName(path: string): string {
  return path.split('/').filter(Boolean).pop() ?? path;
}

/** The app's folder picker: the recent folders by name with the path as the hint, then Choose folder…. */
export function folderChoices(recent: Pick<RecentFolder, 'path'>[]) {
  return [
    ...recent.map((f) => ({ value: f.path, label: folderName(f.path), description: f.path })),
    { value: CHOOSE_FOLDER, label: 'Choose folder…' },
  ];
}

/**
 * Where a visit starts, like a chat app's start screen: the bird and a greeting over the composer, in a column
 * centred in the main area with its contents on the column's left edge, and the spinning egg in the area's top right
 * corner. The greeting is another line each visit and stays the same while the page is open; the bird chirps when
 * it is pointed at (HomeBird). The first line sent opens a conversation (on the model and in the mode picked in the
 * composer's footer, and for Code and Work in the project) and goes to it as its first turn. A suggested prompt only
 * fills the composer, and the prompts follow the Mode picker; today's briefing opens a chat of its own.
 */
export function HomePage({
  request,
  onStart,
  desktop,
  startMode = 'chat',
}: {
  request: Request;
  onStart: (o: StartOptions, handover?: Handover) => Promise<void>;
  /** In the desktop app: the picker lists recent folders and the folder dialog, not the server's projects. */
  desktop?: Pick<DesktopBridge, 'recentFolders' | 'chooseFolder'>;
  /** The mode the picker starts on: a chat unless told otherwise. */
  startMode?: Mode;
}): ReactNode {
  const [mode, setMode] = useState<Mode>(startMode);
  // Chosen once when home opens: a re-render (typing, a picker, the clock passing noon) never swaps the line.
  const [opening] = useState(openingGreeting);
  // Remembered after it is shown, not while rendering, so the next visit opens with another line.
  useEffect(() => writeLastGreeting(opening.index, browserStorage()), [opening.index]);
  const [project, setProject] = useState('');
  // The model: the mode's default, which follows the Mode picker, until the owner picks one for this start.
  const [pickedModel, setPickedModel] = useState<string>();
  const [pickingModel, setPickingModel] = useState(false);
  const models = useModels(request, { open: pickingModel, eager: true });
  const model = chosenModel(mode, models.data?.defaults, pickedModel);
  const modelName = modelLabel(models.data?.models, model);
  const [error, setError] = useState<string>();
  const loaded = useLoad(() => loadHome(request), []);
  const data = loaded.data;
  const recent = useLoad(async () => (desktop ? await desktop.recentFolders() : []), []);
  // Folders picked in the dialog that are not in the recent list yet, newest first.
  const [picked, setPicked] = useState<string[]>([]);
  const recentPaths = recent.data?.map((f) => f.path) ?? [];
  const folders = [...picked.filter((p) => !recentPaths.includes(p)), ...recentPaths];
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
    setProject(picked.project);
  };
  const [starting, run] = usePending();
  const connection = useMemo(() => ({ request }), [request]);
  const folder = (chosen: string) => startFolder(chosen, data?.roots, loaded.error !== undefined);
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
  // Today's briefing is its own button with its own settings: a chat in the first folder on Chat's default model,
  // as `quail today` runs it. The pickers, the Model picker included, belong to the line typed in the box.
  const briefing = () => {
    const where = folder('');
    if ('error' in where) return setError(where.error);
    const carried = leftover(box.current.text, box.current.images);
    run(() => onStart({ cwd: where.cwd, mode: 'chat', today: true, fromRoot: true }, carried)).catch((e: Error) =>
      setError(e.message),
    );
  };

  const pickers = (
    <>
      <Button
        className="home-model"
        variant="ghost"
        size="sm"
        label={model ? `Model: ${modelName}` : 'Model'}
        endContent={<Icon icon="chevronDown" size="sm" />}
        onClick={() => setPickingModel(true)}
      >
        <span className="home-model-name">{modelName}</span>
      </Button>
      <Selector
        label="Mode"
        isLabelHidden
        size="sm"
        variant="ghost"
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
          value={project}
          onChange={(v) =>
            desktop ? void choose(v ?? '').catch((e: Error) => setError(e.message)) : setProject(v ?? '')
          }
          options={[
            { value: '', label: 'No project' },
            ...(desktop
              ? folderChoices(folders.map((path) => ({ path })))
              : (data?.projects.map((p) => ({ value: p.path, label: p.name })) ?? [])),
          ]}
        />
      )}
      {showsProject(mode) && !data && !loaded.error && <Loading text="Loading projects…" />}
    </>
  );

  return (
    <>
      <ChatCorner over />
      <div className="home">
        <h1 className="sr-only">New conversation</h1>
        <HomeBird />
        <Text as="p" type="display-3" className="home-greeting">
          {opening.text}
        </Text>
        <div className="home-compose">
          <ErrorLine text={error} onDismiss={() => setError(undefined)} />
          <LoadError what="projects" error={loaded.error} onRetry={loaded.reload} />
          <LoadError what="recent folders" error={recent.error} onRetry={recent.reload} />
          <ModelPicker
            open={pickingModel}
            onClose={() => setPickingModel(false)}
            loaded={models}
            current={model}
            onPick={(id) => {
              setPickedModel(pickFor(mode, models.data?.defaults, id));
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
          />
        </div>
        <Button variant="secondary" label="Today's briefing" isDisabled={!data || starting} onClick={briefing} />
        <Suggestions mode={mode} disabled={!data || starting} onPick={(text) => setDraft(text)} />
      </div>
    </>
  );
}
