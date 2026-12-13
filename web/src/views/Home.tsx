import { Button } from '@astryxdesign/core/Button';
import { Selector } from '@astryxdesign/core/Selector';
import { Text } from '@astryxdesign/core/Text';
import { type ReactNode, useMemo, useState } from 'react';
import { setDraft } from '../draft';
import { Bird } from './Bird';
import { Suggestions } from './Brand';
import { Composer } from './Composer';
import { ErrorLine, LoadError, Loading, type Request, useLoad, usePending } from './page';

/** A conversation's kind, as the Mode picker offers it. */
export type Mode = 'chat' | 'code' | 'ask';

/** What a new conversation opens with: its folder, its mode, and whether its first turn is today's briefing. */
export interface StartOptions {
  cwd: string;
  mode: Mode;
  today?: boolean;
}

/** The owner's first line, typed on home, and the images attached to it. */
export interface FirstMessage {
  text: string;
  images: string[];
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

/** The parts of starting a conversation from home, which main.tsx wires to the store, the router and the banner. */
export interface StartSteps {
  /** Opens the conversation and resolves with its id. */
  open: (o: StartOptions) => Promise<string>;
  /** Shows the conversation in place of home. */
  show: (sessionId: string) => void;
  /** Sends a line to it: a command or a message. */
  send: (sessionId: string, text: string, images: string[]) => Promise<unknown>;
  /** Reports a failure home can no longer show, because the page has moved on: the app's error banner. */
  fail: (message: string) => void;
}

/**
 * Opens a conversation, shows it, then sends the owner's first line to it. It rejects only when the conversation did
 * not open, so the home composer puts the text back and says why. After that home is gone, so a failed first send
 * leaves the text as a draft for the new conversation's composer and reports through the app's banner instead.
 */
export async function startConversation(steps: StartSteps, o: StartOptions, first?: FirstMessage): Promise<void> {
  const sessionId = await steps.open(o);
  steps.show(sessionId);
  if (!first) return;
  try {
    await steps.send(sessionId, first.text, first.images);
  } catch (e) {
    setDraft(first.text, sessionId);
    steps.fail((e as Error).message);
  }
}

const MODES = [
  { value: 'chat', label: 'Chat' },
  { value: 'code', label: 'Code' },
  { value: 'ask', label: 'Ask' },
];

/**
 * Where a visit starts, like a chat app's start screen: the bird and the name over the composer, centred in the main
 * area. The first line sent opens a conversation (with the mode and project picked in the composer's footer) and goes
 * to it as its first turn. A suggested prompt only fills the composer; today's briefing opens a chat of its own.
 */
export function HomePage({
  request,
  onStart,
}: {
  request: Request;
  onStart: (o: StartOptions, first?: FirstMessage) => Promise<void>;
}): ReactNode {
  const [mode, setMode] = useState<Mode>('chat');
  const [project, setProject] = useState('');
  const [error, setError] = useState<string>();
  const loaded = useLoad(() => loadHome(request), []);
  const data = loaded.data;
  const [starting, run] = usePending();
  const connection = useMemo(() => ({ request }), [request]);
  const folder = (chosen: string) => startFolder(chosen, data?.roots, loaded.error !== undefined);

  // A rejection here puts the text back in the composer and shows the sentence above it.
  const send = async (text: string, images: string[]) => {
    const where = folder(project);
    if ('error' in where) throw new Error(where.error);
    const started = await run(async () => {
      await onStart({ cwd: where.cwd, mode }, { text, images });
      return true;
    });
    if (!started) throw new Error('A conversation is already starting. Send this once it opens.');
  };
  const briefing = () => {
    const where = folder('');
    if ('error' in where) return setError(where.error);
    run(() => onStart({ cwd: where.cwd, mode: 'chat', today: true })).catch((e: Error) => setError(e.message));
  };

  const pickers = (
    <>
      <Selector
        label="Mode"
        isLabelHidden
        size="sm"
        variant="ghost"
        value={mode}
        onChange={(v) => v && setMode(v as Mode)}
        options={MODES}
      />
      <Selector
        label="Project"
        isLabelHidden
        size="sm"
        variant="ghost"
        value={project}
        onChange={(v) => setProject(v ?? '')}
        options={[
          { value: '', label: 'No project' },
          ...(data?.projects.map((p) => ({ value: p.path, label: p.name })) ?? []),
        ]}
      />
      {!data && !loaded.error && <Loading text="Loading projects…" />}
    </>
  );

  return (
    <div className="home">
      <h1 className="sr-only">New conversation</h1>
      <Bird size="lg" />
      <Text as="p" type="display-3">
        Quail
      </Text>
      <div className="home-compose">
        <ErrorLine text={error} onDismiss={() => setError(undefined)} />
        <LoadError what="projects" error={loaded.error} onRetry={loaded.reload} />
        <Composer connection={connection} onSend={send} onError={setError} footer={pickers} />
      </div>
      <Button variant="secondary" label="Today's briefing" isDisabled={!data || starting} onClick={briefing} />
      <Suggestions disabled={!data || starting} onPick={(text) => setDraft(text)} />
    </div>
  );
}
