import { useAppShellMobile } from '@astryxdesign/core/AppShell';
import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import { ChatLayout, useChatLayoutContext } from '@astryxdesign/core/Chat';
import { Icon } from '@astryxdesign/core/Icon';
import { IconButton } from '@astryxdesign/core/IconButton';
import { Text } from '@astryxdesign/core/Text';
import { SquareTerminal } from 'lucide-react';
import { type ReactNode, useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { foldsActivity, hasRunningActivity } from '../activity';
import { answerError } from '../approval';
import { BUSY_HOLD_MS, busyLineState, busySeed } from '../busy';
import type { Connection, EventFrame } from '../connection';
import { desktopBridge } from '../desktop';
import { setDraft } from '../draft';
import { hatchDue, hatchKey, type Watch, watchTurn } from '../hatch';
import { Markdown } from '../markdown';
import type { Route } from '../router';
import { sentImages } from '../sent';
import { answerTarget, conversationTarget, type ShareRequest, savedFile } from '../share';
import type { Conversations } from '../store';
import { surfaceAction } from '../surface';
import { setTerminalOpen, sidePanes, subscribeTerminal, terminalOpen, toggleTerminal } from '../terminal/pane';
import { conversationHeading, watchScroll } from '../topbar';
import { useVoiceAvailable } from '../voice/available';
import { stopSpeaking, useSpeaking } from '../voice/speaker';
import { useTalk } from '../voice/useTalk';
import { ChatCorner } from './Bird';
import { EmptyConversation } from './Brand';
import { BusyLine, Held } from './BusyLine';
import { Composer } from './Composer';
import { ContextMeter } from './ContextMeter';
import { HatchHold } from './Hatch';
import type { MessageAction } from './MessageActions';
import { SessionModelPicker } from './ModelPicker';
import { PromptDialog } from './PromptDialog';
import { ErrorLine, Loading } from './page';
import { useRevisions } from './Revise';
import { downloadFile, ShareMenu } from './ShareMenu';
import { SideRow } from './SideRow';
import { StatusBar } from './StatusBar';
import { TerminalPane } from './Terminal';
import { type Answer, type MessageBlock, Transcript } from './Transcript';
import { ViewerPane } from './Viewer';
import { ReadingAloud, TalkButton, TalkStatus, VoiceAnnouncer } from './Voice';

/**
 * One conversation: the top bar (its title at the left, Share and the egg in the corner), then the transcript and the
 * composer, whose footer holds the status line and, before Send, the context meter. ChatLayout follows
 * new output only while the reader is at the end; scrolled up, it stays put and offers a button to jump to the latest.
 */
export function Conversation({
  connection,
  conversations,
  sessionId,
  onGo,
}: {
  connection: Connection;
  conversations: Conversations;
  sessionId: string;
  /** A command asked for another page: /settings, or /exit for home. */
  onGo?: (route: Route) => void;
}): ReactNode {
  const state = useSyncExternalStore(
    (fn) => conversations.subscribe(fn),
    () => conversations.get(sessionId),
    () => conversations.get(sessionId),
  );
  const [error, setError] = useState<string>();
  const [showOutput, setShowOutput] = useState(false);
  const [pickingModel, setPickingModel] = useState(false);
  const closeModelPicker = useCallback(() => setPickingModel(false), []);

  // Effects act once: a reconnect resends frames this page already saw, and a page opened later must not replay them.
  const effectSeq = useRef(conversations.get(sessionId)?.lastSeq ?? 0);
  useEffect(
    () =>
      connection.onEvent((f) => {
        if (f.sessionId !== sessionId || f.seq <= effectSeq.current) return;
        effectSeq.current = f.seq;
        clientEffect(f, (surface, arg) => {
          const action = surfaceAction(surface, arg);
          if ('go' in action) onGo?.(action.go);
          else if ('show' in action) setShowOutput(true);
          else setError(action.error);
        });
      }),
    [connection, sessionId, onGo],
  );

  const blocks = state?.transcript.blocks ?? [];
  const revisions = useRevisions({
    connection,
    sessionId,
    blocks,
    busy: state?.status.busy ?? false,
    onError: setError,
  });

  // The hatch follows only a turn this page watched run: what it has seen is page-local, and opening or switching to a
  // conversation (or a replay that rebuilt it) starts from nothing, as does a reconnect until it has caught up.
  // Updating the ref in render is safe: the same inputs give the same Watch, so a render that runs twice changes
  // nothing.
  const watch = useRef<Watch | undefined>(undefined);
  watch.current = watchTurn(
    watch.current,
    {
      session: sessionId,
      resets: conversations.resets(sessionId),
      busy: state?.status.busy ?? false,
      endedId: state?.ended?.turnId,
      caughtUp: state?.caughtUp ?? false,
    },
    Date.now(),
  );
  const voice = useVoiceAvailable(connection);
  const blocksNow = state?.transcript.blocks ?? [];
  const talk = useTalk({
    request: connection.request.bind(connection),
    sessionId,
    available: voice,
    busy: state?.status.busy ?? false,
    approvalWaiting: blocksNow.some((b) => b.kind === 'approval' && b.answer === undefined),
    ended: state?.ended,
    blocks: blocksNow,
    caughtUp: state?.caughtUp ?? false,
    onError: setError,
  });
  const speaking = useSpeaking();
  // Escape stops speech wherever the focus is: in Talk it then listens, outside it just goes quiet.
  useEffect(() => {
    if (!speaking) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (talk.phase === 'speaking') talk.interrupt();
      else stopSpeaking();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [speaking, talk.phase, talk.interrupt]);
  const [hatched, setHatched] = useState<string>();
  const endedKey = state?.ended ? hatchKey(sessionId, state.ended.turnId) : undefined;
  const dropHatch = useCallback(() => setHatched(endedKey), [endedKey]);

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
      if (c.kind === 'toggleTerminal') toggleTerminal(sessionId);
    });
  }, [shell, sessionId]);
  const closeTerminal = useCallback(() => setTerminalOpen(sessionId, false), [sessionId]);
  // A phone's top bar names the open conversation already (ShellHeading), so the corner does not say it twice.
  const { isMobile } = useAppShellMobile();

  if (!state) return <Loading text="Opening the conversation…" />;

  // Says whether the engine took the answer, so a card whose answer was lost asks again.
  const answer = (decisionId: string, value: Answer): Promise<boolean> =>
    connection.request('decision.answer', { sessionId, decisionId, answer: value }).then(
      () => true,
      (e: Error) => {
        setError(answerError(conversations.get(sessionId)?.transcript.blocks ?? [], decisionId, e.message));
        return false;
      },
    );
  const request: ShareRequest = (method, params) => connection.request(method, params);
  // An answer is shared under the conversation's title and model, as /copy html writes them.
  const source = { title: state.status.title, model: state.status.model || undefined };
  // What a message offers after Copy: the owner's own words can be edited, retried and deleted; quail's last answer
  // retried; any answer shared.
  const actionsFor = (message: MessageBlock): MessageAction[] => {
    const revise = revisions.actionsFor(message);
    if (message.kind !== 'assistant') return revise;
    const share: MessageAction = {
      id: 'share',
      render: () => (
        <ShareMenu
          what="answer"
          target={answerTarget(message.text, source)}
          version={message.text}
          onError={setError}
        />
      ),
    };
    return [...revise, share];
  };
  const turns = blocks.filter((b) => b.kind === 'user').length;
  const approvalWaiting = blocks.some((b) => b.kind === 'approval' && b.answer === undefined);

  const fold = foldsActivity(state.status.mode);
  const busy = busyLineState({
    busy: state.status.busy,
    approvalWaiting,
    awaiting: state.awaiting,
    activityRunning: fold && hasRunningActivity(blocks, state.status.busy),
    blocks,
  });
  const busyLine =
    busy === 'shown' ? (
      <BusyLine seed={busySeed(sessionId, turns)} />
    ) : (
      busy === 'held' && (
        <Held ms={BUSY_HOLD_MS}>
          <BusyLine seed={busySeed(sessionId, turns)} />
        </Held>
      )
    );
  const { startedAt, endedAt } = watch.current;
  const hatching =
    !state.status.busy &&
    state.ended !== undefined &&
    hatchKey(sessionId, state.ended.turnId) !== hatched &&
    startedAt !== undefined &&
    endedAt !== undefined &&
    hatchDue({ startedAt, endedAt, ended: state.ended, blocks });
  // Where the busy line was, the egg hatches, and its line fades out a few seconds later.
  const tail =
    busyLine ||
    (hatching && <HatchHold key={endedKey} seconds={((endedAt ?? 0) - (startedAt ?? 0)) / 1000} onDone={dropHatch} />);
  const empty = blocks.length === 0 && state.outputs.length === 0 && !showOutput;

  const heading = conversationHeading(state.status);
  const chat = (
    <div className="chat-area">
      <ChatCorner>
        {!isMobile && (
          <div className="chat-heading">
            <h1 className="chat-title">{heading.title}</h1>
            <span className="chat-facts">{heading.facts}</span>
          </div>
        )}
        {shell && (
          <IconButton
            size="sm"
            variant="ghost"
            label={terminalShown ? 'Hide the terminal' : 'Show the terminal'}
            tooltip={terminalShown ? 'Hide the terminal (⌃`)' : 'Show the terminal (⌃`)'}
            icon={<Icon icon={SquareTerminal} />}
            onClick={() => toggleTerminal(sessionId)}
          />
        )}
        {blocks.length > 0 && (
          <ShareMenu
            what="conversation"
            target={conversationTarget(request, sessionId)}
            version={state?.lastSeq}
            busy={state?.status.busy}
            onError={setError}
          />
        )}
      </ChatCorner>
      <div className="conversation" ref={fadeUnderTopBar}>
        <ChatLayout
          composer={
            // biome-ignore lint/a11y/noStaticElementInteractions: Escape from the composer leaves an edit; the box is the control.
            <div className="dock" onKeyDown={revisions.onDockKeyDown}>
              <ErrorLine text={error} onDismiss={() => setError(undefined)} />
              {state.prompt && (
                <PromptDialog
                  prompt={state.prompt}
                  onAnswer={(value) =>
                    void connection
                      .request('prompt.answer', { sessionId, promptId: state.prompt?.promptId ?? '', value })
                      .catch(() => {})
                  }
                />
              )}
              <SessionModelPicker
                connection={connection}
                sessionId={sessionId}
                current={state.status.model}
                open={pickingModel}
                blocked={state.prompt !== undefined}
                onClose={closeModelPicker}
                onError={setError}
              />
              {revisions.bar}
              <TalkStatus phase={talk.phase} level={talk.level} onInterrupt={talk.interrupt} />
              {talk.phase === 'off' && speaking && <ReadingAloud onStop={stopSpeaking} />}
              {voice && <VoiceAnnouncer text={talk.announcement} />}
              <Composer
                connection={connection}
                sessionId={sessionId}
                busy={state.status.busy}
                approvalWaiting={approvalWaiting}
                queue={state.queue}
                onError={setError}
                onSend={revisions.composer.onSend}
                onDraftChange={revisions.composer.onDraftChange}
                voice={voice}
                talk={<TalkButton on={talk.phase !== 'off'} onToggle={talk.toggle} />}
                beforeSend={
                  <ContextMeter
                    used={state.status.contextUsed}
                    limit={state.status.contextLimit}
                    compactAt={state.status.contextCompactAt}
                  />
                }
                footer={
                  <StatusBar
                    status={state.status}
                    approvalWaiting={approvalWaiting}
                    // A command's question is in the way: the picker waits until it is answered.
                    onPickModel={() => setPickingModel(!state.prompt)}
                    onToggleAuto={() =>
                      void connection
                        .request('session.setAuto', { sessionId, auto: !state.status.auto })
                        .catch((e: Error) => setError(e.message))
                    }
                  />
                }
              />
            </div>
          }
          emptyState={
            <>
              <EmptyConversation
                version={connection.engineVersion}
                mode={state.status.mode}
                model={state.status.model || undefined}
                cwd={state.status.cwd}
                onPick={(text) => setDraft(text)}
              />
              {/* Between sending and the first block arriving, the welcome still shows and quail says it is working. */}
              {tail}
            </>
          }
        >
          {!empty && (
            <Followed>
              <Transcript
                blocks={blocks}
                onAnswer={answer}
                folder={state.status.cwd}
                lastOutput={state.lastOutput}
                fold={fold}
                live={state.status.busy}
                editing={revisions.editing}
                actionsFor={actionsFor}
                onError={setError}
                sentImages={sentImages(sessionId, blocks)}
                // Nothing a replay or a rebuild brings moves into place: only what arrives once the page has caught up.
                session={sessionId}
                caughtUp={state.caughtUp}
                stats={state.stats}
                turnModels={state.turnModels}
              />
              {tail}
              {state.outputs.map((markdown, i) => (
                <Card key={i} className="command-output">
                  <Markdown text={markdown} />
                </Card>
              ))}
              {showOutput && (
                <Card className="command-output" role="region" aria-label="Last tool output">
                  {state.lastOutput ? (
                    <>
                      <Text as="p" type="supporting">
                        {state.lastOutput.name} {state.lastOutput.label}
                      </Text>
                      <pre className="code">{state.lastOutput.text || '(no output)'}</pre>
                    </>
                  ) : (
                    <Text as="p" type="supporting">
                      No tool has run in this conversation yet.
                    </Text>
                  )}
                  <Button variant="ghost" size="sm" label="Close" onClick={() => setShowOutput(false)} />
                </Card>
              )}
            </Followed>
          )}
        </ChatLayout>
      </div>
    </div>
  );
  // The 3D viewer sits beside the transcript while the conversation has a part open, and the terminal while it is
  // shown; with both, they share one column, the viewer above. SideRow keeps the transcript in place as panes come
  // and go, and gives the column its handle.
  const cwd = state.status.cwd;
  const panes = sidePanes({ viewer: !!state.viewer?.scene, terminal: !!shell && terminalShown && !!cwd });
  const side =
    panes.length === 0
      ? undefined
      : panes.map((pane) =>
          pane === 'viewer' ? (
            <ViewerPane key="viewer" connection={connection} conversations={conversations} sessionId={sessionId} />
          ) : (
            shell &&
            cwd && (
              <TerminalPane
                key={`terminal:${sessionId}`}
                terminal={shell}
                cwd={cwd}
                sessionId={sessionId}
                onClose={closeTerminal}
              />
            )
          ),
        );
  return <SideRow chat={chat} side={side} />;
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
 * The conversation's content, handed to ChatLayout so it can watch it grow and follow the end. ChatLayout learns of
 * the content only through this ref; Astryx's own ChatMessageList sets it too, but is a live region that would read
 * out every streamed token, so quail marks its own wrapper instead.
 */
function Followed({ children }: { children: ReactNode }): ReactNode {
  const layout = useChatLayoutContext();
  return <div ref={layout?.contentRef}>{children}</div>;
}

/** Copy, save and open: what a command can only ask the page to do. */
function clientEffect(f: EventFrame, onOpen?: (surface: string, arg?: string) => void): void {
  if (f.controller?.kind !== 'client.effect') return;
  const effect = f.controller;
  if (effect.effect === 'copy' && effect.text !== undefined) void navigator.clipboard?.writeText(effect.text);
  if (effect.effect === 'save' && effect.text !== undefined) {
    downloadFile(savedFile({ name: effect.name, mime: effect.mime, text: effect.text }));
  }
  if (effect.effect === 'open' && effect.surface) onOpen?.(effect.surface, effect.arg);
}
