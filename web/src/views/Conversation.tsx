import { useAppShellMobile } from '@astryxdesign/core/AppShell';
import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import { ChatLayout, useChatLayoutContext } from '@astryxdesign/core/Chat';
import { Icon } from '@astryxdesign/core/Icon';
import { IconButton } from '@astryxdesign/core/IconButton';
import { Text } from '@astryxdesign/core/Text';
import { isImeKeyEvent } from '@astryxdesign/core/utils';

import {
  type ComponentProps,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { withoutReversal } from '../../../src/util/text';
import { answerError, questionWaits, waitingReason } from '../approval';
import { type ModeStep, nextApprovalStep } from '../approvalmode';
import { commandRunning } from '../composer';
import { useComposerController } from '../composing';
import type { Connection, EventFrame, Unsure } from '../connection';
import { desktopBridge } from '../desktop';
import { diffOpen, setDiffOpen, subscribeDiff, toggleDiff } from '../diffpane';
import { sendWaitingFor } from '../draft';
import { useErrorLine } from '../errorline';
import { pageTakesEscape } from '../escape';
import { messageBox, type Next } from '../focus';
import { type FollowHandle, followEnd } from '../follow';
import { AppWindow, Cube, GitCompare, Terminal as TerminalIcon } from '../icons';
import { CallLabel } from '../inorder';
import { BUSY_HOLD_MS, hatchOnScreen, type Shown, stopWorks } from '../phase';
import { shownMode, showsProject } from '../pickers';
import type { PicturesStore } from '../pictures';
import { bringBack, isPutAway, newestMockup, partOpened, putAway, subscribePutAway } from '../putaway';
import { noteAnswer, useFocusAfterQuestion, useJustReplaced } from '../questionfocus';
import { effectIdsIn, useReceipts } from '../receipts';
import type { Route } from '../router';
import { imagesShown } from '../sent';
import { sentMessages } from '../senthistory';
import { answerTarget, conversationTarget, type ShareRequest, savedFile } from '../share';
import { stopOf } from '../stop';
import { type ConversationState, type Conversations, type Stopped, shownBlocks, steadyState } from '../store';
import { effectFloor, surfaceAction } from '../surface';
import { toggleTerminal } from '../terminal/live';
import { type SidePane, sidePanes, subscribeTerminal, terminalOpen } from '../terminal/pane';
import { thinkLine } from '../thinkmenu';
import { tickTodo } from '../ticks';
import { readSentImage, readToolImage } from '../toolimages';
import { conversationHeading, watchScroll } from '../topbar';
import { imagesQueued, keptEdits, leftIn, movedFrom, moveHome, subscribeUnsent, unsentStore } from '../unsent';
import { floatingDock, trackDockHeight } from '../viewport';
import { useVoiceAvailable } from '../voice/available';
import { sayHere } from '../voice/say';
import { stopSpeaking, useSpeaking } from '../voice/speaker';
import { takeTalkStart } from '../voice/talkstart';
import { useTalk } from '../voice/useTalk';
import { ApprovalDock, useApprovalDock } from './ApprovalCard';
import { ChatCorner } from './Bird';
import { EmptyConversation } from './Brand';
import { BusyLine, DraftLine, Held } from './BusyLine';
import { Composer } from './Composer';
import { SessionContextMenu, useContextMenu } from './ContextMenu';
import { ContextMeter } from './ContextMeter';
import { DiffPane } from './Diff';
import { HatchHold } from './Hatch';
import { JumpToLatest } from './JumpToLatest';
import { COPY_REFUSED, type MessageAction } from './MessageActions';
import { MockupCompare } from './MockupCompare';
import { MockupsPane, useMockupSource, usePictureTaker } from './Mockups';
import { SessionModelPicker } from './ModelPicker';
import { PageNav } from './PageNav';
import { PromptDialog } from './PromptDialog';
import { ErrorLine, Loading, StoppedLine, UnsureLine } from './page';
import { QuoteButton } from './QuoteButton';
import { useRevisions } from './Revise';
import { SentPlace } from './SentPlace';
import { copyText, downloadFile, ShareMenu } from './ShareMenu';
import { SideRow } from './SideRow';
import { PerchedQuail, useStart } from './StartQuail';
import { StatusBar } from './StatusBar';
import { TerminalPane } from './Terminal';
import { ThemeButton } from './ThemeButton';
import { type Answer, type MessageBlock, Transcript } from './Transcript';
import { TuneDialog, type Tuned } from './Tune';
import { useViewerSource, Viewer } from './Viewer';
import { ReadingAloud, TalkButton, TalkStatus, VoiceAnnouncer } from './Voice';

/**
 * One conversation: the top bar (its title at the left, Share and the egg in the corner), then the transcript and the
 * composer, whose footer holds the status line and, before Send, the context meter. A pending approval docks on top
 * of the composer until it is answered, then shows in the transcript where its call was. The transcript follows new
 * output only while the reader is at the end (follow.ts); scrolled up, it stays put and offers a button to jump to the
 * latest.
 */
export function Conversation(props: ConversationProps): ReactNode {
  // Keyed by conversation, so what belongs to one (the composer's unsent text and images, the error line, the output
  // view, an open model picker) is dropped on a switch rather than carried into the next.
  return <ConversationView key={props.sessionId} {...props} />;
}

interface ConversationProps {
  connection: Connection;
  conversations: Conversations;
  sessionId: string;
  /** Why the page does not hear from the conversation (Conversations.stopped); none while it does or is asking. */
  stopped?: Stopped;
  /** The messages and Stops sent here that the page cannot say arrived (Connection.unsure). */
  unsure?: readonly Unsure[];
  /** A command asked for another page: /settings, or /exit for home. */
  onGo?: (route: Route) => void;
  /** The pictures drawn on this Mac, which only the app has. */
  pictures?: PicturesStore;
}

/** What a message or a command for a conversation that could not be opened gets; the line above says why it could not. */
const NOT_OPEN = {
  message: 'Not sent, because this conversation is not open. Press Try again first; your message stays here.',
  command: 'The command did not run, because this conversation is not open. Press Try again first.',
};

function ConversationView({
  connection,
  conversations,
  sessionId,
  stopped,
  unsure = [],
  onGo,
  pictures,
}: ConversationProps): ReactNode {
  // Steady while an answer streams: only LiveTranscript draws its words.
  const steady = useRef<ConversationState>(undefined);
  const now = () => {
    steady.current = steadyState(steady.current, conversations.get(sessionId));
    return steady.current;
  };
  const state = useSyncExternalStore((fn) => conversations.subscribe(fn), now, now);
  const { text: error, say: setError, sending } = useErrorLine();
  const start = useStart();
  // One question at a time, the oldest: the one being read is never swapped for a newer one under the owner's finger.
  const question = state?.prompts.at(0);
  const questionFocused = useFocusAfterQuestion(question?.promptId);
  const justReplaced = useJustReplaced(question?.promptId);
  // The last tool's output, opened by /output at the end of the transcript: the turn it was opened after (null before
  // the first). The next turn closes it, or that turn would run above it.
  const [outputAt, setOutputAt] = useState<string | null>();
  const [pickingModel, setPickingModel] = useState(false);
  const closeModelPicker = useCallback(() => setPickingModel(false), []);
  const openModelPicker = useCallback(() => setPickingModel(true), []);
  // The status line's model button, where the model menu opens and which toggles it.
  const modelButton = useRef<HTMLButtonElement>(null);

  // The model whose values /tune has open.
  const [tuned, setTuned] = useState<Tuned>();
  const closeTune = useCallback(() => setTuned(undefined), []);

  // Where the context goes, at the ring by Send or from /context.
  const contextMenu = useContextMenu(state?.status.contextUsed);
  const askContext = contextMenu.ask;

  // Effects act once: a reconnect resends frames this page already saw, and a page opened later must not replay them.
  // Frame numbers count per conversation, so what this page has seen is kept for the conversation it is showing.
  const effectSeen = useRef({ sessionId, seq: conversations.get(sessionId)?.lastSeq ?? 0 });
  // Reset when the conversation changes, before any of its frames arrive: later, lastSeq would count them as replayed.
  // biome-ignore lint/correctness/useExhaustiveDependencies: only a change of conversation resets the floor
  useEffect(() => {
    effectSeen.current = effectFloor(effectSeen.current, sessionId, conversations.get(sessionId)?.lastSeq ?? 0);
  }, [sessionId]);
  useEffect(
    () =>
      connection.onEvent((f) => {
        const seen = effectSeen.current;
        if (f.sessionId !== sessionId || seen.sessionId !== sessionId || f.seq <= seen.seq) return;
        seen.seq = f.seq;
        clientEffect(f, (surface, arg) => {
          const action = surfaceAction(surface, desktopBridge() !== undefined, arg);
          if ('go' in action) onGo?.(action.go);
          else if ('show' in action && action.show === 'context') {
            askContext();
            // /context can be home's first line: no message follows it, so the welcome need not wait for one.
            setFirstOnItsWay(false);
          } else if ('show' in action && action.show === 'changes') {
            setDiffOpen(sessionId, true);
            setFirstOnItsWay(false);
          } else if ('show' in action && action.show === 'tune') {
            const status = conversations.get(sessionId)?.status;
            if (status) setTuned({ model: status.model, mode: status.mode });
            setFirstOnItsWay(false);
          } else if ('show' in action) setOutputAt(conversations.get(sessionId)?.transcript.turnId ?? null);
          else setError(action.error);
        });
        copyEffect(f, connection, setError);
      }),
    [connection, sessionId, onGo, askContext, conversations, setError],
  );

  const follow = useFollowEnd();
  const blocks = state?.transcript.blocks ?? [];
  /** What the transcript draws: also a command that is still being prepared. */
  const onPage = state ? shownBlocks(state) : [];
  const dock = useApprovalDock(blocks);
  const history = useMemo(() => sentMessages(blocks), [blocks]);
  // Opened from home with its first message on the way: the welcome card would show for a moment and be replaced, so
  // the conversation waits quietly for that message instead, unless the send fails.
  const [firstOnItsWay, setFirstOnItsWay] = useState(() => sendWaitingFor(sessionId));
  useEffect(() => {
    if (onPage.length > 0 || error) setFirstOnItsWay(false);
  }, [onPage.length, error]);
  // What the owner sends goes in at the end, so the transcript goes there with it. A message queued behind a running
  // turn shows above the box instead, and the reader keeps their place.
  const busyNow = state?.status.busy ?? false;
  // Only once the engine has taken it: a refused edit leaves the reader at the message they are editing.
  const leaving = () => {
    const taken = sending();
    return () => {
      if (!busyNow) follow.jump();
      taken();
    };
  };
  // The composer's state lives here, so Edit can fill the box and send in its place.
  const composer = useComposerController({
    connection,
    onError: setError,
    onSending: leaving,
    refusal: (what) => (stopped ? NOT_OPEN[what] : undefined),
    say: (arg) => sayHere(arg, { voice, hush }),
  });
  const revisions = useRevisions({
    connection,
    sessionId,
    blocks,
    busy: busyNow,
    onError: setError,
    onSending: leaving,
    composer,
    caughtUp: state?.caughtUp ?? false,
  });
  useEditedInSight(revisions.editing, follow.show);

  const gone = stopped?.gone === true;
  // Read by the composer as it goes, which is after its last draw.
  const goneNow = useRef(gone);
  goneNow.current = gone;
  // A conversation that is gone has no box, so no Talk button either: Talk must not go on listening there.
  const voice = useVoiceAvailable(connection) && !gone;
  const blocksNow = state?.transcript.blocks ?? [];
  const talk = useTalk({
    request: connection.request.bind(connection),
    engine: connection.instance,
    sessionId,
    available: voice,
    gone,
    busy: state?.status.busy ?? false,
    approvalWaiting: blocksNow.some((b) => b.kind === 'approval' && b.answer === undefined),
    ended: state?.ended,
    blocks: blocksNow,
    caughtUp: state?.caughtUp ?? false,
    inTouch: () => conversations.holdsAll(sessionId),
    onError: setError,
  });
  // Home's Talk button opened this conversation: Talk comes on once the engine says voice is offered.
  // biome-ignore lint/correctness/useExhaustiveDependencies: toggle is stable; this looks once per conversation and voice.
  useEffect(() => {
    if (voice && takeTalkStart(sessionId)) talk.toggle();
  }, [voice, sessionId]);
  const speaking = useSpeaking();
  useEffect(() => {
    if (gone) stopSpeaking();
  }, [gone]);
  /**
   * Stops speech: an answer in Talk, which then listens, or what quail says while it thinks, which goes on thinking.
   * Outside Talk it just goes quiet.
   */
  const hush = useCallback(() => {
    if (talk.phase === 'speaking' || talk.phase === 'thinking') talk.interrupt();
    else stopSpeaking();
  }, [talk.phase, talk.interrupt]);
  // Escape does it wherever the focus is.
  useEffect(() => {
    if (!speaking && !talk.canQuiet) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isImeKeyEvent(e)) hush();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [speaking, talk.canQuiet, hush]);
  // What the page had seen when it began showing this conversation, so a turn it did not watch never hatches. Set in
  // render: hatchOnScreen is pure, so a render that runs twice changes nothing.
  const shown = useRef<Shown>(undefined);
  const [dropped, setDropped] = useState<string>();
  const onScreen = hatchOnScreen({ sessionId, phase: state?.phase, shown: shown.current, dropped });
  shown.current = onScreen.shown;
  const hatch = onScreen.hatch;
  const dropHatch = useCallback(() => setDropped(hatch?.key), [hatch?.key]);

  // The Quail app's terminal: shown per conversation, toggled by View ▸ Terminal or the corner's button. quail web has
  // no terminal on its bridge (it has no bridge at all), so it never offers one.
  const shell = desktopBridge()?.terminal;
  const terminalShown = useSyncExternalStore(
    subscribeTerminal,
    () => terminalOpen(sessionId),
    () => terminalOpen(sessionId),
  );
  useEffect(() => {
    if (!shell) return;
    return desktopBridge()?.onCommand((c) => {
      if (c.kind === 'toggleTerminal') void toggleTerminal(sessionId);
    });
  }, [shell, sessionId]);
  // The changes: shown per conversation, toggled by View ▸ Changes in the app or the corner's button. The patch comes
  // from the engine, so quail web has the pane too.
  const diffShown = useSyncExternalStore(
    subscribeDiff,
    () => diffOpen(sessionId),
    () => diffOpen(sessionId),
  );
  // View ▸ Changes is on for any window in a folder, but only code and work show the pane: elsewhere the shortcut
  // leaves the switch alone, so the pane can't pop open later when the mode changes.
  const mode = state?.status.mode;
  useEffect(
    () =>
      desktopBridge()?.onCommand((c) => {
        if (c.kind === 'toggleDiff' && mode && showsProject(mode)) toggleDiff(sessionId);
      }),
    [sessionId, mode],
  );
  const closeDiff = useCallback(() => setDiffOpen(sessionId, false), [sessionId]);
  // A phone's top bar names the open conversation already (ShellHeading), so the corner does not say it twice.
  const { isMobile } = useAppShellMobile();

  // The 3D viewer while the conversation has a part open and the mockups while it has a set, unless the owner put the
  // pane away: then the corner's button brings it back, and so does a part or a mockup newer than it had.
  const opened = partOpened(state?.viewer?.scene);
  const drawn = newestMockup(state?.mockups);
  const viewerAway = useSyncExternalStore(
    subscribePutAway,
    () => isPutAway(sessionId, 'viewer', opened),
    () => isPutAway(sessionId, 'viewer', opened),
  );
  const mockupsAway = useSyncExternalStore(
    subscribePutAway,
    () => isPutAway(sessionId, 'mockups', drawn),
    () => isPutAway(sessionId, 'mockups', drawn),
  );
  const closeViewer = useCallback(() => putAway(sessionId, 'viewer', opened), [sessionId, opened]);
  const closeMockups = useCallback(() => putAway(sessionId, 'mockups', drawn), [sessionId, drawn]);
  /** The corner's button for each pane there is one for. */
  const corner = useRef<Partial<Record<SidePane, HTMLElement | null>>>({});
  /**
   * What takes the keyboard when a pane goes holding it, whatever closed it: the corner's button that brings the pane
   * back, or the message box when that went as well (the mockups were cleared).
   */
  const focusAfter =
    (pane: SidePane): Next =>
    () =>
      corner.current[pane] ?? messageBox();
  const viewerSource = useViewerSource(connection, conversations, sessionId, viewerAway, setError);
  // Compare goes over the transcript when the owner asks.
  const mockupSource = useMockupSource(connection, conversations, sessionId, setError);
  usePictureTaker(mockupSource);
  const [comparing, setComparing] = useState<string>();
  const stopComparing = useCallback(() => setComparing(undefined), []);

  // What the transcript's rows are given stays the same function between renders: a row is drawn again only when
  // something it is given changed (sameRow), and a streamed word changes none of these.
  // Says whether the engine took the answer, so a card whose answer was lost asks again.
  const answer = useCallback(
    (decisionId: string, value: Answer): Promise<boolean> =>
      connection.request('decision.answer', { sessionId, decisionId, answer: value }).then(
        () => true,
        (e: Error) => {
          setError(answerError(conversations.get(sessionId)?.transcript.blocks ?? [], decisionId, e.message));
          return false;
        },
      ),
    [connection, conversations, sessionId, setError],
  );
  const readImage = useCallback((path: string) => readToolImage(connection, sessionId, path), [connection, sessionId]);
  const askEngine = useCallback<Connection['request']>(
    (method, params) => connection.request(method, params),
    [connection],
  );
  const onTick = useMemo(() => tickTodo(connection), [connection]);
  const readSent = useCallback((id: string) => readSentImage(connection, sessionId, id), [connection, sessionId]);
  const drawings = useMemo(() => pictures && onGo && { store: pictures, go: onGo }, [pictures, onGo]);
  // An answer is shared under the conversation's title and model, as /copy html writes them.
  const title = state?.status.title;
  const model = state?.status.model || undefined;
  // What a message offers after Copy: the owner's own words can be edited, retried and deleted; quail's last answer
  // retried; any answer forked from and shared.
  const { actionsFor: revisionsOf } = revisions;
  const actionsFor = useCallback(
    (message: MessageBlock): MessageAction[] => {
      const revise = gone ? [] : revisionsOf(message);
      if (message.kind !== 'assistant') return revise;
      const share: MessageAction = {
        id: 'share',
        render: () => (
          <ShareMenu
            what="answer"
            target={answerTarget(message.text, { title, model })}
            version={message.text}
            onError={setError}
          />
        ),
      };
      return [...revise, share];
    },
    [revisionsOf, title, model, setError, gone],
  );
  // What it says of a failure reaches the page as `stopped`.
  const askAgain = () => void conversations.attach(sessionId).catch(() => {});
  // A conversation that is gone has no box, so what was not sent there goes to New's as soon as that is known: the
  // owner may leave by any link. While a message is edited the box holds the edit, and the store the draft set aside.
  // A message that was still on its way follows once it fails, which redraws the line.
  const editing = revisions.editing !== undefined;
  // biome-ignore lint/correctness/useExhaustiveDependencies: what is left is read once, as the conversation goes.
  useEffect(() => {
    if (!gone) return;
    const queued = conversations.get(sessionId);
    const edit = editing ? composer.getSnapshot().text : undefined;
    const edits = keptEdits(sessionId);
    const left = leftIn({ draft: unsentStore.get(sessionId), edits, edit, queue: queued?.queue ?? [] });
    moveHome(sessionId, left, queued && imagesQueued(queued));
  }, [gone, sessionId]);
  const movedHere = () => movedFrom(sessionId);
  const left = useSyncExternalStore(subscribeUnsent, movedHere, movedHere);
  const stoppedLine = stopped && (
    <StoppedLine
      stopped={stopped}
      left={left}
      onRetry={askAgain}
      onNew={() => onGo?.({ page: 'home' })}
      onList={() => onGo?.({ page: 'sessions' })}
    />
  );
  if (!state) return stoppedLine ?? <Loading text="Opening the conversation…" />;

  const request: ShareRequest = (method, params) => connection.request(method, params);
  // Unlike the phase's `owner`, this outlives the turn: an approval a turn ended on stays unanswered in the transcript.
  const approvalWaiting = blocks.some((b) => b.kind === 'approval' && b.answer === undefined);
  const cycleStep = nextApprovalStep(state.status);
  /** Asks the engine for something the status line offers: a refusal is said, and an older error goes once it is done. */
  const askFor = (ask: () => Promise<unknown>) => {
    const taken = sending();
    ask().then(taken, (e: Error) => setError(e.message));
  };
  /** Auto goes through its own request; plan mode is the `/plan` command. Either way the engine's mode event moves the switch. */
  const takeStep = (step: ModeStep) =>
    askFor(() =>
      step.kind === 'auto'
        ? connection.request('session.setAuto', { sessionId, auto: step.on })
        : connection.request('command.invoke', { sessionId, line: step.on ? '/plan on' : '/plan off' }),
    );
  const line = 'busyLine' in state.phase ? state.phase.busyLine : undefined;
  const busyLine =
    line &&
    (line.held ? (
      <Held ms={BUSY_HOLD_MS}>
        <BusyLine seed={line.seed} />
      </Held>
    ) : line.text !== undefined ? (
      <DraftLine text={line.text} />
    ) : (
      <BusyLine seed={line.seed} reading={line.reading} />
    ));
  // Where the busy line was, the egg hatches, and its line fades out a few seconds later. In the transcript both are
  // the newest turn's last row; before the first block, they follow the welcome.
  const tail = busyLine || (hatch && <HatchHold key={hatch.key} seconds={hatch.seconds} onDone={dropHatch} />);
  const showOutput = outputAt !== undefined && outputAt === state.transcript.turnId;
  const empty = onPage.length === 0 && !showOutput;
  /** A reopened conversation's history is on its way until it has caught up: no welcome card meanwhile. */
  const welcomes = empty && !firstOnItsWay && state.caughtUp;

  const heading = conversationHeading(state.status);
  // Only a conversation in a project folder has changes to show (code and work mode).
  const offersChanges = showsProject(state.status.mode);
  const chat = (
    <div className="chat-area">
      <ChatCorner>
        {!isMobile && <PageNav />}
        {!isMobile && (
          <div className="chat-heading">
            <h1 className="chat-title">
              {heading.folder && (
                <>
                  <span className="chat-folder">{heading.folder}</span>{' '}
                  <span className="chat-slash" aria-hidden="true">
                    /
                  </span>{' '}
                </>
              )}
              <span className="chat-name">{heading.title}</span>
            </h1>
          </div>
        )}
        {!!state.viewer?.scene && (
          <IconButton
            ref={(el: HTMLElement | null) => {
              corner.current.viewer = el;
            }}
            size="sm"
            variant="ghost"
            label={viewerAway ? 'Show the 3D viewer' : 'Hide the 3D viewer'}
            tooltip={viewerAway ? 'Show the 3D viewer' : 'Hide the 3D viewer'}
            icon={<Icon icon={Cube} />}
            onClick={() => (viewerAway ? bringBack(sessionId, 'viewer') : closeViewer())}
          />
        )}
        {!!state.mockups?.sets.length && (
          <IconButton
            ref={(el: HTMLElement | null) => {
              corner.current.mockups = el;
            }}
            size="sm"
            variant="ghost"
            label={mockupsAway ? 'Show the mockups' : 'Hide the mockups'}
            tooltip={mockupsAway ? 'Show the mockups' : 'Hide the mockups'}
            icon={<Icon icon={AppWindow} />}
            onClick={() => (mockupsAway ? bringBack(sessionId, 'mockups') : closeMockups())}
          />
        )}
        {offersChanges && (
          <IconButton
            ref={(el: HTMLElement | null) => {
              corner.current.diff = el;
            }}
            size="sm"
            variant="ghost"
            label={diffShown ? 'Hide the changes' : 'Show the changes'}
            tooltip={`${diffShown ? 'Hide the changes' : 'Show the changes'}${desktopBridge() ? ' (⌃⇧G)' : ''}`}
            icon={<Icon icon={GitCompare} />}
            onClick={() => toggleDiff(sessionId)}
          />
        )}
        {shell && (
          <IconButton
            ref={(el: HTMLElement | null) => {
              corner.current.terminal = el;
            }}
            size="sm"
            variant="ghost"
            label={terminalShown ? 'Hide the terminal' : 'Show the terminal'}
            tooltip={terminalShown ? 'Hide the terminal (⌃`)' : 'Show the terminal (⌃`)'}
            icon={<Icon icon={TerminalIcon} />}
            onClick={() => void toggleTerminal(sessionId)}
          />
        )}
        <ThemeButton />
        {!gone && blocks.some((b) => b.kind !== 'output') && (
          <ShareMenu
            what="conversation"
            target={conversationTarget(request, sessionId)}
            version={state?.lastSeq}
            busy={state?.status.busy}
            onError={setError}
          />
        )}
      </ChatCorner>
      <div
        className="conversation"
        data-mode={shownMode(state.status.mode)}
        // On the element rather than read with :has(), which would have every change on the page restyle all of it.
        data-empty={welcomes ? '' : undefined}
        ref={fadeUnderTopBar}
        inert={comparing !== undefined}
      >
        <ChatLayout
          scrollButton={<JumpToLatest behind={follow.behind} onJump={follow.jump} raised={start.words !== undefined} />}
          composer={
            gone ? (
              <div className="dock" ref={measureDock}>
                {stoppedLine}
                <ErrorLine text={error} onDismiss={() => setError(undefined)} />
              </div>
            ) : (
              // biome-ignore lint/a11y/noStaticElementInteractions: Escape from the composer leaves an edit; the box is the control.
              <div className="dock" ref={measureDock} onKeyDown={revisions.onDockKeyDown}>
                <PerchedQuail />
                {stoppedLine}
                <UnsureLine unsure={unsure} />
                <ErrorLine text={error} onDismiss={() => setError(undefined)} />
                {question && (
                  <PromptDialog
                    key={question.promptId}
                    prompt={question}
                    later={state.prompts.length - 1}
                    asked={commandRunning(sessionId)}
                    onFocused={questionFocused}
                    onAnswer={(value) => {
                      if (justReplaced()) return;
                      noteAnswer();
                      void connection
                        .request('prompt.answer', { sessionId, promptId: question.promptId, value })
                        .catch(() => {});
                    }}
                  />
                )}
                <SessionModelPicker
                  connection={connection}
                  sessionId={sessionId}
                  current={state.status.model}
                  open={pickingModel}
                  blocked={question !== undefined}
                  onClose={closeModelPicker}
                  onOpen={openModelPicker}
                  anchorRef={modelButton}
                  onError={setError}
                />
                {revisions.bar}
                <TalkStatus
                  phase={talk.phase}
                  level={talk.level}
                  canQuiet={talk.canQuiet}
                  onInterrupt={talk.interrupt}
                />
                {talk.phase === 'off' && speaking && <ReadingAloud onStop={stopSpeaking} />}
                {voice && <VoiceAnnouncer text={talk.announcement} />}
                {/* Last before the composer, so the card meets it (.approval-dock in app.css). */}
                <ApprovalDock
                  approvals={dock.approvals}
                  onAnswer={answer}
                  onKeep={dock.keep}
                  folder={state.status.cwd}
                  auto={state.status.auto}
                  session={sessionId}
                  caughtUp={state.caughtUp}
                />
                <Composer
                  connection={connection}
                  controller={composer}
                  sessionId={sessionId}
                  folder={state.status.cwd}
                  busy={state.status.busy}
                  turnRuns={state.status.busy && state.running !== undefined}
                  canStop={stopWorks(state.status)}
                  stop={stopOf(sessionId, state)}
                  approvalWaiting={approvalWaiting}
                  escapeTaken={pageTakesEscape({
                    speaking: speaking || talk.phase === 'speaking' || talk.canQuiet,
                    editing,
                    prompt: question !== undefined,
                    comparing: comparing !== undefined,
                  })}
                  // Shift+Tab, as in the terminal; while an approval waits the switches are off, so the key is too, and
                  // while a command asks something it is the way back to the question, above the box.
                  onCycleMode={cycleStep && !approvalWaiting && !question ? () => takeStep(cycleStep) : undefined}
                  queue={state.queue}
                  queueIds={state.queueIds}
                  queueForOwner={state.queueForOwner}
                  queueNext={state.queueNext}
                  // Until the transcript has caught up, its last message may be any of them.
                  history={state.caughtUp ? history : undefined}
                  onError={setError}
                  voice={voice}
                  keepRecording={() => goneNow.current}
                  talk={<TalkButton on={talk.phase !== 'off'} onToggle={talk.toggle} />}
                  beforeSend={
                    <ContextMeter
                      used={state.status.contextUsed}
                      limit={state.status.contextLimit}
                      compactAt={state.status.contextCompactAt}
                      buttonRef={contextMenu.button}
                      asked={contextMenu.asked}
                      open={contextMenu.shown}
                    />
                  }
                  footer={
                    <StatusBar
                      status={state.status}
                      approvalWaiting={approvalWaiting}
                      questionWaiting={approvalWaiting && questionWaits(blocks)}
                      // The menu owns the button's toggle; while a command's question is in the way it opens nothing.
                      modelButton={modelButton}
                      onPickThink={(level) =>
                        askFor(() => connection.request('command.invoke', { sessionId, line: thinkLine(level) }))
                      }
                      onToggleAuto={() => takeStep({ kind: 'auto', on: !state.status.auto })}
                      onTogglePlan={() => takeStep({ kind: 'plan', on: !state.status.planMode })}
                    >
                      <SentPlace composer={composer} />
                    </StatusBar>
                  }
                />
                {/* After the composer, whose ring it opens at: the menu looks for its button as it is drawn, so before
                    it the press that follows the first count would find no menu. */}
                <SessionContextMenu
                  connection={connection}
                  sessionId={sessionId}
                  open={contextMenu.shown}
                  blocked={question !== undefined}
                  busy={state.status.busy}
                  waiting={approvalWaiting ? waitingReason(questionWaits(blocks)) : undefined}
                  onClose={contextMenu.close}
                  onOpen={contextMenu.open}
                  onSummarize={() => void composer.run('/compact')}
                  anchorRef={contextMenu.button}
                />
              </div>
            )
          }
          emptyState={
            <>
              {welcomes && <EmptyConversation mode={state.status.mode} />}
              {/* Between sending and the first block arriving, the welcome still shows and quail says it is working. */}
              {tail}
            </>
          }
        >
          {!empty && (
            <Followed attach={follow.attach}>
              <LiveTranscript
                conversations={conversations}
                request={askEngine}
                docked={dock.ids}
                onAnswer={answer}
                folder={state.status.cwd}
                lastOutput={state.lastOutput}
                cardOutputs={state.cardOutputs}
                mode={state.status.mode}
                live={state.status.busy}
                draft={state.draft}
                reading={state.reading}
                editing={revisions.editing}
                covered={question !== undefined || comparing !== undefined}
                actionsFor={actionsFor}
                onError={setError}
                readImage={readImage}
                onTick={onTick}
                readSent={readSent}
                pictures={drawings}
                // Nothing a replay or a rebuild brings moves into place: only what arrives once the page has caught up.
                session={sessionId}
                caughtUp={state.caughtUp}
                stats={state.stats}
                turnModels={state.turnModels}
                tail={tail}
              />
              {!gone && !editing && comparing === undefined && (
                <QuoteButton waiting={approvalWaiting || question !== undefined} />
              )}
              {showOutput && (
                <Card className="command-output" role="region" aria-label="Last tool output">
                  <LastOutput output={state.lastOutput} />
                  <Button variant="ghost" size="sm" label="Close" onClick={() => setOutputAt(undefined)} />
                </Card>
              )}
            </Followed>
          )}
        </ChatLayout>
      </div>
      {comparing && mockupSource && (
        <MockupCompare
          source={mockupSource}
          set={comparing}
          onClose={stopComparing}
          focusAfter={focusAfter('mockups')}
        />
      )}
      <TuneDialog connection={connection} tuned={tuned} onClose={closeTune} onError={setError} />
    </div>
  );
  // The 3D viewer sits beside the transcript while the conversation has a part open, the mockups while it has a set
  // (both until put away), and the changes and the terminal while they are shown; they share one column, the viewer at
  // the top. SideRow keeps the transcript in place as panes come and go, and gives the column its handle.
  const cwd = state.status.cwd;
  const panes = sidePanes({
    viewer: !!state.viewer?.scene && !!viewerSource && !viewerAway,
    mockups: !!state.mockups?.sets.length && !!mockupSource && !mockupsAway,
    diff: offersChanges && diffShown,
    terminal: !!shell && terminalShown && !!cwd,
  });
  const paneFor = (pane: SidePane): ReactNode => {
    if (pane === 'viewer')
      return (
        viewerSource && (
          <Viewer
            key={`viewer:${sessionId}`}
            source={viewerSource}
            onClose={closeViewer}
            focusAfter={focusAfter('viewer')}
          />
        )
      );
    if (pane === 'mockups')
      return (
        mockupSource && (
          <MockupsPane
            key={`mockups:${sessionId}`}
            source={mockupSource}
            onCompare={setComparing}
            onClose={closeMockups}
            focusAfter={focusAfter('mockups')}
          />
        )
      );
    if (pane === 'diff')
      return (
        <DiffPane
          key={`diff:${sessionId}`}
          connection={connection}
          sessionId={sessionId}
          busy={state.status.busy}
          onClose={closeDiff}
          focusAfter={focusAfter('diff')}
        />
      );
    return (
      shell &&
      cwd && (
        <TerminalPane
          key={`terminal:${sessionId}`}
          terminal={shell}
          cwd={cwd}
          owner={sessionId}
          draftFor={sessionId}
          focusAfter={focusAfter('terminal')}
          titleOf={(id) => conversations.get(id)?.status.title}
        />
      )
    );
  };
  const side = panes.length === 0 ? undefined : panes.map(paneFor);
  return <SideRow chat={chat} side={side} />;
}

/** The transcript, drawn again as words stream into it, which nothing around it is (see steadyState). */
function LiveTranscript({
  conversations,
  session,
  request,
  ...rest
}: Omit<ComponentProps<typeof Transcript>, 'blocks' | 'sentImages' | 'receipts'> & {
  conversations: Conversations;
  session: string;
  /** What asks the engine what came of the acts the conversation's calls did (useReceipts). */
  request?: Connection['request'];
}): ReactNode {
  const now = () => {
    const state = conversations.get(session);
    return state && shownBlocks(state);
  };
  const shown = useSyncExternalStore((fn) => conversations.subscribe(fn), now, now) ?? [];
  const images = imagesShown(session, conversations.get(session)?.transcript.blocks ?? [], shown);
  const receipts = useReceipts(request, effectIdsIn(shown), session);
  return <Transcript {...rest} session={session} blocks={shown} sentImages={images} receipts={receipts} />;
}

/**
 * Fades the transcript out under the top bar while it is scrolled down (watchScroll): `.conversation` holds the
 * fade, and ChatLayout, its first child, is what scrolls. A ref callback, so it follows the element itself.
 */
function fadeUnderTopBar(conversation: HTMLDivElement | null): (() => void) | undefined {
  const scroller = conversation?.firstElementChild;
  if (!conversation || !(scroller instanceof HTMLElement)) return undefined;
  return watchScroll(conversation, scroller);
}

/**
 * Measures the dock as it floats over the transcript (trackDockHeight), so a focused item is scrolled clear of it.
 * A ref callback on the dock: the scroller is `.conversation`'s first child, as for fadeUnderTopBar.
 */
function measureDock(dock: HTMLDivElement | null): (() => void) | undefined {
  const conversation = dock?.closest('.conversation');
  const scroller = conversation?.firstElementChild;
  const box = dock && scroller ? floatingDock(scroller, dock) : undefined;
  if (!(conversation instanceof HTMLElement) || !(box instanceof Element)) return undefined;
  return trackDockHeight(conversation, box);
}

/** Following the end of the transcript (follow.ts): whether the reader is behind it, the jump back, and the hookup. */
function useFollowEnd() {
  const [behind, setBehind] = useState(false);
  const handle = useRef<FollowHandle | null>(null);
  const attach = useCallback((scroller: HTMLElement, content: HTMLElement) => {
    const follow = followEnd(scroller, content, setBehind);
    handle.current = follow;
    return () => {
      follow.stop();
      handle.current = null;
      setBehind(false);
    };
  }, []);
  const jump = useCallback(() => handle.current?.follow(), []);
  const show = useCallback((el: Element) => handle.current?.show(el), []);
  return { behind, attach, jump, show };
}

/**
 * Keeps the message being edited in sight as its edit opens: the editing bar and the message's words make the dock
 * taller, and the follower would answer that by going to the end, away from an older message. It is shown before the
 * page is painted, and once more when the dock's new height is known (trackDockHeight), which the message is kept
 * clear of.
 */
function useEditedInSight(editing: string | undefined, show: (el: Element) => void): void {
  useLayoutEffect(() => {
    if (editing === undefined) return;
    const reveal = () => {
      const message = document.querySelector('li[data-editing]');
      if (message) show(message);
    };
    reveal();
    const frame = requestAnimationFrame(reveal);
    return () => cancelAnimationFrame(frame);
  }, [editing, show]);
}

/**
 * The conversation's content (`.chat-messages`, whose items keep the dock's room under them when focused: app.css),
 * whose end quail follows itself (follow.ts). It does not hand ChatLayout its contentRef:
 * that would start Astryx's own follower, whose spring falls behind bursty output and which stops for good when a
 * folding row and new output land together. The scroller is ChatLayout's root, attached by the time effects run.
 */
function Followed({
  children,
  attach,
}: {
  children: ReactNode;
  attach: (scroller: HTMLElement, content: HTMLElement) => () => void;
}): ReactNode {
  const layout = useChatLayoutContext();
  const content = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const scroller = layout?.scrollContainerRef.current;
    if (!scroller || !content.current) return undefined;
    return attach(scroller, content.current);
  }, [layout, attach]);
  return (
    <div ref={content} className="chat-messages">
      {children}
    </div>
  );
}

/** The last tool's output in full, under the call it came from (/output). */
export function LastOutput({ output }: { output?: { name: string; label: string; text: string } }): ReactNode {
  if (!output)
    return (
      <Text as="p" type="supporting">
        No tool has run in this conversation yet.
      </Text>
    );
  return (
    <>
      <Text as="p" type="supporting">
        {withoutReversal(output.name)} <CallLabel tool={output.name} label={output.label} />
      </Text>
      <pre className="code">{withoutReversal(output.text) || '(no output)'}</pre>
    </>
  );
}

/** /copy's text goes on the clipboard, and quail hears of it once it is there; a browser that refuses is said here. */
function copyEffect(f: EventFrame, connection: Pick<Connection, 'request'>, onError: (message: string) => void): void {
  const effect = f.controller;
  if (effect?.kind !== 'client.effect' || effect.effect !== 'copy' || effect.text === undefined) return;
  const { sessionId } = f;
  const { copyId } = effect;
  void copyText(effect.text).then(
    () => {
      if (copyId) connection.request('copy.done', { sessionId, copyId }).catch(() => {});
    },
    () => onError(COPY_REFUSED),
  );
}

/** Save and open: what else a command can only ask the page to do. */
function clientEffect(f: EventFrame, onOpen?: (surface: string, arg?: string) => void): void {
  if (f.controller?.kind !== 'client.effect') return;
  const effect = f.controller;
  if (effect.effect === 'save' && effect.text !== undefined) {
    downloadFile(savedFile({ name: effect.name, mime: effect.mime, text: effect.text }));
  }
  if (effect.effect === 'open' && effect.surface) onOpen?.(effect.surface, effect.arg);
}
