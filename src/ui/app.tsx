import { Box, Static, Text, useApp, useWindowSize } from 'ink';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { applySetting } from '../agent/livesettings';
import {
  type Draft,
  type PreparedMessage,
  readyMessage,
  type Sender,
  type VisionCheck,
  visionRefusal,
} from '../agent/ready';
import { shownInstead } from '../agent/request';
import { STOPPED_BEFORE_SENT } from '../agent/revise';
import { type ApprovalAnswer, blockedByHook, type PromptHook, type Session } from '../agent/session';
import { FRAME_MS } from '../art/motion';
import { isProjectMode } from '../config';
import { type CustomCommand, loadCommands } from '../custom/commands';
import { ownWords } from '../custom/owncommands';
import { loadSkills } from '../custom/skills';
import { TITLES_SHOWN } from '../interaction/actionsearch';
import type { ContextBreakdown } from '../interaction/contextview';
import { routeInput, runsImage } from '../interaction/input';
import { savedAs } from '../interaction/lifecycle';
import { createPathCache } from '../interaction/mentionpaths';
import type { ViewerShown } from '../interaction/slash';
import type { SendAgain } from '../interaction/slash/host';
import { readyOn } from '../interaction/turnpins';
import { mcpClients, mcpPromptCommands, mcpSkipped } from '../mcp';
import { saveMemory, suggestMemories } from '../memory';
import { capturesUnfinished, flushAllCaptures } from '../memory/capture';
import { letGoOfModel } from '../models/inuse';
import { configPath } from '../paths';
import { autoModeWarning } from '../startup';
import { searchTitles } from '../store/db';
import { unlessStopped } from '../util/unlessstopped';
import { EXPAND_KEY, findableActions, REDRAW_KEY, resumeLine, type TerminalAction, terminalActions } from './actions';
import { Approval } from './approval';
import { useTerminalChrome } from './chrome';
import { pasteClipboardImage } from './clipboard';
import { complete } from './complete';
import { answerWidth, INSET, Inset, MemoryReview, Select, useTicker } from './components';
import type { ConflictChoice, ConflictPrompt } from './conflict';
import { ConflictDialog } from './conflictdialog';
import { ConnectBox } from './connect';
import { ContextPanel } from './contextpanel';
import { flowchartsLoaded } from './flowchart';
import { drainNext, type Followup, FollowupQueue, type Readying } from './followups';
import { pulse } from './gradient';
import { Header } from './header';
import { loadHistory } from './history';
import { TextInput } from './input';
import { isLiveItem, useItemRenderer } from './items';
import { countsQuickPresses, pressesSoFar } from './keyinput';
import { autoAnswersWaiting, guarded, nextMode, usePromptKeys } from './keys';
import { exitSteps } from './lifecycle';
import { mentionCandidates } from './mentions';
import type { ModelBrowser } from './modelbrowser';
import { ModelPanel } from './modelpanel';
import { Question } from './question';
import { type Queued, QueuedRows } from './queuedrows';
import { ScrollHint, useViewport, ViewportFrame } from './scroll';
import { SettingsPanel } from './settings';
import {
  type EditPrompt,
  helpList,
  newEditBox,
  type Picker,
  redrawTranscript,
  runSlash,
  type SlashHost,
  type TuneOpening,
} from './slash';
import { StatusBar, useStatusLine } from './statusbar';
import { theme } from './theme';
import { lastToolOutput, startupNotices, useTranscript } from './transcript';
import { TunePanel } from './tunepanel';
import { canStop, InlineFrame, openPlan, TurnStatus, TurnView, useTurn } from './turn';
import { abovePrompt, chromeLayout, PROMPT_BESIDE_BOX_MIN_ROWS, promptLines, transcriptKey } from './viewport';

/** The terminal as a sender: a dragged-in, pasted or typed image path attaches without an `@`. */
const TERMINAL: Sender = { barePaths: true };

export interface AppProps {
  session: Session;
  version: string;
  /** The command line's message (src/cli/draft.ts), sent as the first turn. */
  initialPrompt?: Draft;
  /** Ask mode: answer once, then exit. */
  oneShot?: boolean;
  /** Plain `quail` chose code mode because the folder is a git repo: say so at start-up. */
  codeFromRepo?: boolean;
  showBanner?: boolean;
  /** Resolves when the model has been loaded in the background. */
  warm?: Promise<void>;
  /** The memory sync started with the terminal: resolves to a notice when it failed. */
  memorySync?: Promise<string | undefined>;
  /** Fill the terminal (alternate screen) with a scrollable transcript instead of printing into scrollback. */
  fullscreen?: boolean;
  /** What the start-up trust picker turned on, said once the app opens. */
  trustedNotice?: string;
  /** What -c says when it found no conversation to carry on with. */
  nothingToContinue?: string;
  /** Called when /resume switches to another session, so the caller saves that one on the way out. */
  onSession?: (s: Session) => void;
  /** The caller's own queue of follow-ups, so that it can say on the way out which were never sent. */
  followups?: FollowupQueue;
  /** The terminal's 3D viewer window, for /view3d (see CommandHost.showViewer); absent in ask mode. */
  showViewer?: () => Promise<ViewerShown>;
  /** Hands the caller a way to put a notice in the transcript (the viewer window's URL); returns how to stop. */
  viewerNotices?: (show: (text: string, tone: 'info' | 'error') => void) => () => void;
}

export function App({
  session: initialSession,
  version,
  initialPrompt,
  oneShot,
  codeFromRepo,
  showBanner = true,
  warm,
  memorySync,
  fullscreen = false,
  trustedNotice,
  nothingToContinue,
  onSession,
  followups,
  showViewer,
  viewerNotices,
}: AppProps) {
  const { exit } = useApp();
  const { columns, rows } = useWindowSize();
  const width = answerWidth(columns || 80);
  const sessionRef = useRef(initialSession);
  const session = sessionRef.current;

  const { items, push, notice, md, replay, reset, clear } = useTranscript(showBanner, width);
  // notice is a new function every render; the viewer window's notices use the latest through this.
  const noticeRef = useRef(notice);
  noticeRef.current = notice;
  useEffect(() => viewerNotices?.((text, tone) => noticeRef.current(text, tone)), [viewerNotices]);
  const [picker, setPicker] = useState<Picker | null>(null);
  // /model: the model picker, with Find on Hugging Face and downloads.
  const [browser, setBrowser] = useState<ModelBrowser | null>(null);
  // /context: where the context goes, as it was when the panel opened.
  const [context, setContext] = useState<ContextBreakdown | null>(null);
  // /undo or /rewind found changes made outside quail and asks before overwriting them; /assistant and /tell-me-when ask
  // in the same box. One that comes while another is open waits behind it: each has somebody waiting for its answer.
  const [conflicts, setConflicts] = useState<readonly ConflictPrompt[]>([]);
  const conflict = conflicts.at(0);
  /** Close the conflict dialog, then act on the choice (a rewind replays the transcript, so the dialog goes first). */
  const answerConflict = (c: ConflictPrompt, choice: ConflictChoice) => {
    setConflicts((open) => open.filter((other) => other !== c));
    c.onChoose(choice);
  };
  // The prompt box is lent out: to a sent message that is changed (/edit), or for the words an action needs.
  const [editing, setEditing] = useState<EditPrompt | null>(null);
  // Times the open box was put back holding refused text; with the edit's id it names one drawing of the box.
  const [editRedraws, setEditRedraws] = useState(0);
  /** Close the edit, then tell whoever opened it what was sent (undefined for esc): what it is for follows. */
  const finishEdit = (e: EditPrompt, text: string | undefined) => {
    setEditing(null);
    e.onDone(text);
  };
  /** Enter in the edit box. A line the prompt would run as a command stays in the box, with a sentence. */
  const sendEdit = (e: EditPrompt, text: string) => {
    const refused = e.refusal?.(text);
    if (refused) {
      notice(refused, 'warn');
      // The box cleared itself on Enter: draw it again holding what was typed.
      setEditRedraws((n) => n + 1);
      return setEditing({ ...e, text });
    }
    if (e.isTyped(text)) remember(text.trim());
    finishEdit(e, text);
  };
  // /connect <provider>: asking for an API key.
  const [connect, setConnect] = useState<{ provider: string } | null>(null);
  // /settings: the settings page, open in place of the input until esc or ctrl+c closes it.
  const [settings, setSettings] = useState(false);
  // /tune: the values of the model it was asked for, as they were when the panel opened.
  const [tune, setTune] = useState<TuneOpening | null>(null);
  const [review, setReview] = useState<string[] | null>(null);
  const [suggesting, setSuggesting] = useState(false);
  // ctrl+t push-to-talk is recording or transcribing in the prompt.
  const [dictating, setDictating] = useState(false);
  const [searching, setSearching] = useState(false);
  // @mention paths per folder, re-listed at most every few seconds so new files show up.
  const mentionPaths = useMemo(() => createPathCache(), []);

  // What was sent and hasn't started; ↑ in an empty input takes the newest back to edit.
  const queue = useRef(followups ?? new FollowupQueue());
  const {
    busy,
    isBusy,
    setBusy,
    phase,
    setPhase,
    approval,
    setApproval,
    abortRef,
    turnStart,
    lastStats,
    runTurn,
    runBang,
    live,
    status,
  } = useTurn({
    sessionRef,
    oneShot,
    width,
    transcript: { push, notice },
    steering: queue.current.steering,
    redrawFrom: (s) => redrawTranscript({ clearScreen, reset, replay }, s),
    rerender: () => rerender(),
    finished: (...end) => finished(...end),
    refreshStatus: () => refreshStatus(),
    onStart: (typed, picked) => {
      queue.current.started(typed, picked);
      showQueue();
    },
    onIdle: () => {
      // The turn that /exit stopped: what quail still waits for stays on screen.
      if (exiting.current) return showRemembering();
      giveBack();
      drainQueue();
    },
    exit,
  });
  const { stdout, staticKey, reprint, redraw, clearScreen, finished, suspend } = useTerminalChrome({
    cwd: session.cwd,
    ui: session.config.ui,
    enabled: !oneShot,
    fullscreen,
    busy,
    approval: approval?.req,
    turnStart,
    onResize: () => setScroll(0),
  });

  // ctrl+o: show code blocks, thinking and tool output in full instead of folded.
  const [expanded, setExpanded] = useState(false);
  const [modelReady, setModelReady] = useState(!warm);
  const [, force] = useState(0);
  const rerender = () => force((x) => x + 1);
  const history = useRef<string[]>(oneShot ? [] : loadHistory());
  // What ↑ offers in /edit's box: the messages in the history, without the commands and shell lines.
  const editId = editing?.id;
  const messageHistory = useMemo(
    () => (editId === undefined ? [] : history.current.filter((line) => routeInput(line).kind === 'message')),
    [editId],
  );
  const [queued, setQueued] = useState<Queued>({ labels: [] });
  /** The last Enter that was to send a message in may have been the one before it, held down, so it did nothing. */
  const tooSoon = useRef(false);
  const showQueue = () => {
    const { readying, leavesText, goesIn } = queue.current;
    const pause = tooSoon.current || !countsQuickPresses();
    setQueued({ labels: queue.current.labels(), waitsFor: readying?.waitsFor, again: !leavesText, goesIn, pause });
  };
  /**
   * Whether what is sent now has to wait: for the work that runs, or behind what was sent before it. A turn is over a
   * moment before the next follow-up starts, and a message sent in that moment must not go in front of it.
   */
  const mustQueue = () => isBusy() || queue.current.length > 0;
  const enqueue = (f: Followup) => {
    queue.current.push(f);
    startNext();
  };
  const recallQueued = () => {
    const back = queue.current.recall();
    showQueue();
    return back;
  };
  /** The press of Enter that last sent something from the prompt box, or sent a message into the turn. */
  const lastEnter = useRef(0);
  /**
   * Enter on the empty box while a turn runs: the oldest of what waits goes in at the turn's next step. Not with the
   * press that queued it, held or read twice, nor with one that only leaves what the owner has scrolled up to.
   */
  const sendIn = () => {
    const press = pressesSoFar();
    const isRepeat = press === lastEnter.current;
    // Noted first: held down, the press that went back to the end comes again there, where it would send the message.
    lastEnter.current = press;
    if (scroll > 0 || abortRef.current?.signal.aborted) return;
    tooSoon.current = isRepeat;
    const refused = isRepeat ? undefined : queue.current.sendIn();
    if (refused) notice(refused, 'info');
    showQueue();
  };
  const submitTyped = (value: string, typed?: string) => {
    lastEnter.current = pressesSoFar();
    tooSoon.current = false;
    submit(value, typed);
  };
  const putBack = useRef<(text: string) => void>(null);
  /** What was typed while an /edit waited, for when its box, back after Esc, has closed. */
  const draft = useRef('');
  /** Puts a message in the prompt to edit or leave: in its draft, while the box is lent out. */
  const putInPrompt = (text: string) => {
    if (putBack.current) return putBack.current(text);
    draft.current = draft.current ? `${text}\n${draft.current}` : text;
  };
  /** Whether quail would be idle but for a message or command that is still being readied. */
  const isReadying = () => !oneShot && !isBusy() && !!queue.current.readying?.waitsFor;
  /** Puts that message or command back in the prompt, to edit or leave. */
  const takeBack = () => {
    const text = queue.current.takeBack();
    if (text !== undefined) putInPrompt(text);
    startNext();
  };
  const exiting = useRef(false);
  /**
   * Puts the message of a turn that has ended back in the prompt when Stop came before it was sent. Leaving stops the
   * turn too, and then the message is said with the rest on the way out (unsentNote). One that waits for the owner to
   * choose a model takes the follow-ups with it: each would only be held back in its turn, with the same notice.
   */
  const giveBack = () => {
    if (exiting.current) return;
    const { unsent, heldBack } = sessionRef.current;
    const text = queue.current.ended(unsent);
    // Without a message of its own what ended was no turn (`!cmd`), and `heldBack` is still that of the turn before it.
    if (text !== undefined) putInPrompt([text, ...(heldBack ? queue.current.recallAll() : [])].join('\n'));
    showQueue();
  };
  /** Says what a command, a message or an action failed with (see guarded). */
  const failed = (message: string) => notice(`That failed: ${message}`, 'error');
  /**
   * Starts the next follow-up, if it is ready. Not while something runs, which drains the queue as it ends: two turns
   * at once would both write to the conversation. Nor while quail is leaving, which stops the turn too: what still
   * waits is said on the way out (unsentNote).
   */
  const startNext = () => {
    if (!exiting.current && !isBusy())
      drainNext(queue.current, {
        turn: (text, opts) => guarded(() => runTurn(text, opts), failed),
        shell: (cmd) => guarded(() => runBang(cmd), failed),
      });
    showQueue();
  };
  /** Ends the readying of `place` (FollowupQueue.settle), and starts what can start now. False when it was taken back. */
  const settle = (place: Followup, ready?: Followup) => {
    const isKept = queue.current.settle(place, ready);
    startNext();
    return isKept;
  };
  /** Once quail is idle (after a turn, `/compact` or `!cmd`): the next follow-up, when that work has unwound. */
  const drainQueue = () => {
    if (queue.current.length) setTimeout(startNext, 0);
  };
  const custom = useMemo<CustomCommand[]>(() => loadCommands(session.cwd), [session.cwd]);
  const skills = useMemo(() => loadSkills(session.cwd), [session.cwd]);
  // MCP servers start before the app, so their prompt commands are known by its first render.
  const prompts = useMemo(() => mcpPromptCommands(), []);
  const commands = useMemo(() => helpList(custom, skills, prompts), [custom, skills, prompts]);
  const actions = useMemo(() => terminalActions(commands, ownWords(custom, prompts)), [commands, custom, prompts]);

  const frame = useTicker(FRAME_MS, busy || !modelReady); // each tick redraws the frame: ~8 fps is smooth enough

  // Refresh the status line now and then (background jobs finish on their own).
  useTicker(2000, !busy && !oneShot);

  useEffect(() => {
    warm?.then(() => setModelReady(true));
  }, [warm]);

  // notice is a new function every render; the sync's promise is what decides when this runs.
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs once per sync, see above
  useEffect(() => {
    memorySync?.then((text) => text && notice(text, 'warn')).catch(() => {});
  }, [memorySync]);

  // Custom status line: a shell command from the config, given the session as JSON.
  const [statusText, refreshStatus] = useStatusLine(sessionRef);

  // Once, on mount. runTurn is a new function every render, so listing it here would replay the session, repost
  // the notices and restart the initial prompt on every render, which renders again: a loop.
  // biome-ignore lint/correctness/useExhaustiveDependencies: start-up runs once, see above
  useEffect(() => {
    if (session.conversation.view.messages.length) replay(session);
    for (const [text, tone] of startupNotices(session, {
      oneShot,
      codeFromRepo,
      mcp: mcpClients(),
      mcpSkipped: mcpSkipped(),
      trusted: trustedNotice,
      nothingToContinue,
    }))
      notice(text, tone);
    refreshStatus();
    if (initialPrompt) void sendFirst(initialPrompt);
  }, []);

  // ── leaving: offer to remember things from the chat ───────────────────────
  function showRemembering() {
    setBusy(true);
    setPhase('remembering');
  }

  async function requestExit() {
    const s = sessionRef.current;
    if (exiting.current) return exit();
    exiting.current = true;
    queue.current.stop();
    const userTurns = s.conversation.view.messages.filter((m) => m.role === 'user').length;
    const { holdsMoney } = s;
    const steps = exitSteps({ busy, mode: s.mode, userTurns, capture: s.config.memory.capture, holdsMoney });
    if (steps.abortTurn) {
      approval?.resolve('no');
      setApproval(null);
      abortRef.current?.abort();
    }
    if (capturesUnfinished()) {
      // The last turn's facts, here or in a conversation that was left for this one, haven't been captured yet: do it
      // now rather than lose them. ctrl+c leaves at once.
      showRemembering();
      await flushAllCaptures('as long as it takes').catch(() => {});
      setBusy(false);
    }
    if (!steps.offerMemories) return exit();
    showRemembering();
    try {
      const from = { inUse: s.model, carries: s.carries(), holdsMoney };
      const facts = await suggestMemories(s.config, s.conversation.view.messages, from);
      setBusy(false);
      if (facts.length) setReview(facts);
      else exit();
    } catch {
      exit();
    }
  }

  /**
   * Opens a dialog in place of the /context or /tune panel or a list. Those can be opened while another command is
   * still reading its own list (/model's catalogues, /resume's sessions); both on screen would both take each key.
   */
  const inPlaceOfLists =
    <A extends unknown[]>(open: (...args: A) => void) =>
    (...args: A) => {
      setContext(null);
      setTune(null);
      setPicker(null);
      open(...args);
    };

  // ── slash commands ────────────────────────────────────────────────────────
  const slashHost = (): SlashHost => ({
    s: sessionRef.current,
    current: () => sessionRef.current,
    showViewer,
    // A command must change nothing any more once quail is leaving, and what it sends waits, to be said as not sent.
    busy: () => exiting.current || mustQueue(),
    isWorking: () => exiting.current || isBusy(),
    commands,
    notice,
    md,
    push,
    reset,
    clear,
    clearScreen,
    replay,
    setPicker: inPlaceOfLists(setPicker),
    setEditing: inPlaceOfLists(setEditing),
    prepareSend,
    openModelBrowser: inPlaceOfLists((b) => {
      b.onClose = () => setBrowser(null);
      setBrowser(b);
    }),
    openContext: (b) => {
      setBrowser(null);
      setContext(b);
    },
    openTune: (t) => {
      // The values took a moment to read: quail may be leaving by now, or another panel or list may be open.
      if (exiting.current) return;
      setContext(null);
      setPicker(null);
      setBrowser(null);
      setTune(t);
    },
    setConflict: inPlaceOfLists((c) => setConflicts((open) => [...open, c])),
    setConnect: inPlaceOfLists(setConnect),
    openSettings: inPlaceOfLists(() => setSettings(true)),
    requestExit,
    showLastOutput,
    toggleAuto,
    setPlanMode,
    rerender,
    phase,
    setBusy,
    setPhase,
    abortRef,
    drainQueue,
    enqueue,
    settle,
    runTurn,
    submitMessage: (text) => submitMessage(text),
    stdout,
    switchSession: (next) => {
      // The same conversation in another mode goes on with the model it has.
      if (next.model !== sessionRef.current.model) letGoOfModel(sessionRef.current);
      if (next.browser !== sessionRef.current.browser) void sessionRef.current.browser?.forget();
      sessionRef.current = next;
      onSession?.(next);
    },
  });

  // ── the action search ─────────────────────────────────────────────────────
  /** Does what a picked action does: most run their command (runPicked), a few are a key. */
  function runAction(action: TerminalAction, words?: string) {
    if (action.value === EXPAND_KEY) return toggleExpanded();
    if (action.value === REDRAW_KEY) return redraw();
    if (action.asks !== undefined && words === undefined) return askWords(action, action.asks);
    runPicked(words === undefined ? action.value : `${action.value} ${words}`);
  }

  /** Runs a command as if it had been typed, but the draft and the ↑ history stay as they are. */
  function runPicked(line: string) {
    setScroll(0);
    guarded(() => runSlash(line, { ...slashHost(), picked: true }), failed);
  }
  // A turn can go on while the list or its box is open: what is picked acts on what is on screen by then.
  const latestRunAction = useRef(runAction);
  latestRunAction.current = runAction;

  /** Asks for the words an action needs in the prompt box, then runs it with them. */
  async function askWords(action: TerminalAction, asks: string) {
    const words = await new Promise<string | undefined>((onDone) =>
      setEditing(
        newEditBox({
          title: action.label,
          keys: 'enter runs it · esc cancels',
          text: '',
          placeholder: asks,
          isTyped: () => false,
          onDone,
        }),
      ),
    );
    if (words !== undefined) latestRunAction.current(action, words);
  }

  /** ctrl+p: lists every action, to search and run, and finds the saved conversations by title, to resume. */
  const findAction = () =>
    setPicker({
      title: 'Find an action or a conversation',
      items: actions,
      search: findableActions((typed) => searchTitles(typed, TITLES_SHOWN)),
      onSelect: (value) => {
        // The conversation on screen is where the owner is by closing the list.
        if (value === resumeLine(savedAs(sessionRef.current))) return;
        // A conversation's row is no action of the list, and says the whole command.
        latestRunAction.current(actions.find((a) => a.value === value) ?? { label: value, value });
      },
    });

  /** Hands the waiting approval or question its answer and closes the box. */
  function answerApproval(answer: ApprovalAnswer) {
    approval?.resolve(answer);
    setApproval(null);
  }

  function toggleAuto() {
    const s = sessionRef.current;
    s.auto = !s.auto;
    if (s.auto) s.planMode = false;
    const warning = autoModeWarning(s);
    if (warning) notice(warning, 'warn');
    rerender();
    if (s.auto && approval && autoAnswersWaiting(approval.req)) answerApproval('yes');
  }

  function setPlanMode(on: boolean) {
    const s = sessionRef.current;
    s.planMode = on;
    if (on) s.auto = false;
    notice(on ? 'Plan mode: quail investigates read-only, then asks you to approve a plan' : 'Plan mode off', 'ok');
    rerender();
  }

  /** shift+tab: code mode cycles ask first → auto → plan; elsewhere it toggles auto. */
  function cycleMode() {
    const s = sessionRef.current;
    const next = nextMode(s, !!approval);
    if (next === 'toggle-auto') return toggleAuto();
    s.auto = next.auto;
    s.planMode = next.planMode;
    rerender();
  }

  /**
   * The command line's message, readied as a typed one is: only the owner's typed words are read, never piped input
   * or quail's briefing. A one-shot run that can't send it says why and exits with an error. /image runs as the command
   * it is: as a message, its words would go to the chat model.
   */
  async function sendFirst(draft: Draft) {
    if (draft.own && runsImage(draft.text)) return guarded(() => runSlash(draft.text, slashHost()), failed);
    if ((await send(draft)) || !oneShot) return;
    process.exitCode = 1;
    exit();
  }

  /**
   * Sends a message: it takes its place among those that wait, is readied there, and starts when its turn comes. False
   * when it is refused, which the user is told. Readying can wait for the model's server, which is asked whether the
   * model sees images. Until it answers the message is on screen, Esc takes it back, the ones after it wait behind it,
   * and a command that would put it in another conversation has to wait.
   */
  async function send(draft: Draft): Promise<boolean> {
    const typed = draft.typed ?? draft.text;
    const stop = new AbortController();
    const place: Followup = { text: draft.text, typed, display: typed, readying: { waitsFor: 'images', stop } };
    queue.current.push(place);
    // Only a message that has to wait for the server is shown waiting: any other is on its way before the next frame.
    const askServer: VisionCheck = (model, config) => {
      showQueue();
      return unlessStopped(stop.signal, () => visionRefusal(model, config));
    };
    const ready = await readyMessage(sessionRef.current, draft, TERMINAL, askServer).catch((e: unknown) => {
      settle(place);
      throw e;
    });
    if ('refused' in ready) {
      if (settle(place)) notice(ready.refused, 'warn');
      return false;
    }
    const { text, display, images, ownWords, unread, notAttached } = ready;
    // What did not go with it is said under the message as it starts, or at once when it has to wait its turn.
    const waits = isBusy() || queue.current.readying !== place.readying;
    const message = { text, display, typed, images, ownWords, unread };
    const isKept = settle(place, waits ? message : { ...message, notAttached });
    if (isKept && waits && notAttached) notice(notAttached, 'warn');
    return true;
  }
  const submitMessage = async (v: string, typed?: string) => void (await send({ text: v, typed, own: {} }));

  /**
   * A message of /retry or /edit, checked as submitMessage checks one and by the UserPromptSubmit hooks, before
   * the conversation is cut: a message that would not be sent is refused while nothing has changed. It has a place
   * among those that wait, as `send` gives one, until it is sent or given up: the command still has the files to put
   * back and the conversation to cut.
   */
  async function prepareSend(v: string, o: SendAgain = {}) {
    const s = sessionRef.current;
    const draft = { text: v, images: o.images, ...(o.own ? { own: { unread: o.unread } } : {}) };
    const { label, typedLine, unread, pins, imagesGone, steers } = o;
    const readying: Readying = { waitsFor: undefined, stop: new AbortController(), again: true };
    const { signal } = readying.stop;
    // A command waits under the line that was typed for it. An edited one is the owner's text and stands for itself.
    const display = shownInstead({ label, typedLine, ownWords: o.own ? v : undefined });
    const place: Followup = { text: v, display, readying };
    queue.current.push(place);
    const waitFor = <T,>(waitsFor: Readying['waitsFor'], work: () => Promise<T>) => {
      readying.waitsFor = waitsFor;
      showQueue();
      return unlessStopped(signal, work);
    };
    const check = async (): Promise<{ ready: PreparedMessage; hooked: PromptHook } | { refused: string }> => {
      if (pins?.model) await s.learnWhereModelsRun(signal);
      const ready = await readyMessage(readyOn(s, pins), draft, TERMINAL, (...ask) =>
        waitFor('images', () => visionRefusal(...ask)),
      );
      if ('refused' in ready || signal.aborted)
        return { refused: 'refused' in ready ? ready.refused : STOPPED_BEFORE_SENT };
      const hasHooks = s.settings.hooks.some((h) => h.event === 'UserPromptSubmit');
      const hooked = hasHooks ? await waitFor('hooks', () => s.promptHook(ready.text, signal)) : { outcome: undefined };
      if (!hooked || signal.aborted) return { refused: STOPPED_BEFORE_SENT };
      return hooked.outcome?.block ? { refused: blockedByHook(hooked.outcome.block) } : { ready, hooked };
    };
    const checked = await check().catch((e: unknown) => {
      settle(place);
      throw e;
    });
    if ('refused' in checked) {
      settle(place);
      return checked;
    }
    readying.waitsFor = undefined;
    showQueue();
    const { ready, hooked } = checked;
    const send = () => {
      queue.current.settle(place, undefined);
      const { text, images, ownWords, notAttached } = ready;
      const display = shownInstead({ label, typedLine, ownWords }) ?? ready.display;
      const words = { ownWords, unread, typedLine, label };
      void runTurn(text, { display, images, hooked, ...words, notAttached, imagesGone, steers, ...pins });
    };
    return { send, giveUp: () => void settle(place) };
  }

  function toggleExpanded() {
    setExpanded((x) => !x);
    setScroll(0);
    // Inline mode printed the transcript into scrollback: wipe the screen and reprint it folded / unfolded.
    if (!fullscreen) reprint(true);
  }

  /** /output: the last tool's whole output (the transcript shows only a summary). */
  function showLastOutput() {
    const out = lastToolOutput(items);
    if ('notice' in out) return notice(out.notice, 'info');
    push({ kind: 'md', first: true, rendered: out.rendered });
  }

  // ── render ────────────────────────────────────────────────────────────────
  // The file list is cached per folder for a few seconds and `complete` memoises its ranking per query, so the
  // renders between keystrokes (and spinner ticks) don't rescan or re-rank.
  const completer = useCallback(
    (value: string, cursor: number) =>
      complete(value, cursor, commands, mentionCandidates(value, session.cwd, mentionPaths)),
    [commands, mentionPaths, session.cwd],
  );
  const ctxPct = Math.round(session.contextUsage * 100);
  const boxOpen = !!(approval || picker || browser || context || conflict || connect || settings || tune);
  const promptHidden = boxOpen && (rows || 24) < PROMPT_BESIDE_BOX_MIN_ROWS;
  // The input box is three rows when it holds one line; the viewport measures the real height after each frame.
  const layout = chromeLayout(rows || 24, columns || 80, { inputRows: promptHidden ? 0 : 3, fullscreen });
  // What a panel over the prompt box may take: the columns between the margins, and the rows the transcript would
  // have, less what stands under it. A panel that takes more pushes its own keys and the status bar off.
  const plan = openPlan(session, busy);
  const above = promptHidden
    ? { queued: 0, plan: 0, rows: 0 }
    : abovePrompt({
        room: layout.transcript,
        open: boxOpen,
        queued: queued.labels.length,
        plan: plan.length,
        busyLine: busy && !approval,
        prompt: promptLines(rows || 24),
      });
  const boxWidth = (columns || 80) - INSET.left - INSET.right;
  const boxRows = layout.transcript - above.rows;
  // The approval and question boxes need every row of a short window, where the status bar's own blank row is enough.
  const rowsUnderBox = promptHidden ? 0 : 1;

  // Fullscreen keeps the banner mounted while it is in view, so its egg spins; inline prints it once into <Static>.
  const renderItem = useItemRenderer({ session, version, columns, width, expanded, animate: fullscreen });
  const { scroll, setScroll, move, page, viewportRef, contentRef, transcript } = useViewport({
    enabled: fullscreen,
    items,
    rows: layout.transcript,
    columns,
    keyOf: (it) =>
      `${it.id}:${columns}:${expanded ? 1 : 0}:${it.kind === 'banner' ? session.model : ''}:${flowchartsLoaded() ? 1 : 0}`,
    render: renderItem,
    isLive: isLiveItem,
  });

  // ── submit and global keys ────────────────────────────────────────────────
  const { submit, remember, exitArmed } = usePromptKeys({
    oneShot,
    fullscreen,
    isBusy,
    mustQueue,
    phase,
    approval,
    setApproval,
    abortRef,
    review: !!review,
    connect: !!connect,
    closeConnect: () => setConnect(null),
    picker: !!picker || !!browser || !!context || !!conflict || settings || !!tune,
    closePicker: () => {
      setPicker(null);
      setBrowser(null);
      setContext(null);
      setSettings(false);
      setTune(null);
      if (conflict) answerConflict(conflict, 'cancel');
    },
    dictating,
    searching,
    editing: !!editing && !suggesting && !boxOpen,
    cancelEdit: () => editing && finishEdit(editing, undefined),
    history,
    enqueue,
    isReadying,
    takeBack,
    suggesting,
    scroll: { at: scroll, toBottom: () => setScroll(0), move, page },
    cycleMode,
    toggleExpanded,
    suspend,
    redraw,
    exit,
    requestExit,
    runBang,
    runSlash: (line) => runSlash(line, slashHost()),
    submitMessage,
    failed,
  });

  const turnView = (
    <Inset>
      <TurnView
        {...live}
        phase={phase}
        frame={frame}
        width={width}
        expanded={expanded}
        first={!items.length || items[items.length - 1].kind !== 'md'}
        view={{ rows: rows || 24, scroll: fullscreen ? scroll : 0 }}
      />
    </Inset>
  );

  const bottom = (
    <>
      <Inset>
        {connect ? (
          <ConnectBox
            provider={connect.provider}
            width={boxWidth}
            maxRows={boxRows - 1}
            onClose={(saved) => {
              setConnect(null);
              if (saved) notice(saved, 'ok');
            }}
          />
        ) : null}
        {/* What can be open mid-turn (this page, a list, the /context panel) stands aside while an approval waits, or
            one Enter would answer both. */}
        {settings && !approval ? (
          <SettingsPanel
            config={session.config}
            path={configPath()}
            width={boxWidth}
            maxRows={boxRows - 1}
            onApplied={(field) => applySetting(session, field.key)}
            onClose={() => setSettings(false)}
          />
        ) : null}
        {tune ? (
          <TunePanel
            key={tune.view.model}
            {...tune}
            path={configPath()}
            width={boxWidth}
            maxRows={boxRows - 1}
            // An approval, or a box that was opened while the values were read. It stays mounted, with what is typed.
            aside={!!(approval || settings || connect || conflict)}
            isWorking={() => exiting.current || mustQueue()}
            say={(text, tone) => noticeRef.current(text, tone)}
            onClose={() => setTune(null)}
          />
        ) : null}
        {approval?.req.question ? (
          <Question
            req={approval.req}
            width={boxWidth}
            // Less the blank row under the box: the box may fill the rest, and must not pass it.
            maxRows={boxRows - rowsUnderBox}
            rowsUnder={rowsUnderBox}
            onAnswer={answerApproval}
          />
        ) : approval ? (
          <Approval
            req={approval.req}
            autoAvailable={isProjectMode(session.mode)}
            auto={session.auto}
            width={boxWidth}
            maxRows={boxRows - rowsUnderBox}
            rowsUnder={rowsUnderBox}
            onAnswer={answerApproval}
          />
        ) : null}

        {/* /assistant asks in it while a turn runs, which may ask too: one key must not answer both. */}
        {conflict && !approval ? (
          <ConflictDialog
            prompt={conflict}
            width={boxWidth}
            maxRows={boxRows - 1}
            onChoose={(c) => answerConflict(conflict, c)}
          />
        ) : null}

        {picker && !approval ? (
          <Select
            title={picker.title}
            items={picker.items}
            search={picker.search}
            width={boxWidth}
            rows={boxRows}
            onCancel={() => setPicker(null)}
            onSelect={(v) => {
              setPicker(null);
              picker.onSelect(v);
            }}
          />
        ) : null}

        {browser ? (
          <ModelPanel browser={browser} width={width - 6} visible={Math.max(3, (rows || 24) - 16)} rows={boxRows - 2} />
        ) : null}

        {context && !approval ? (
          <ContextPanel
            breakdown={context}
            width={width - 4}
            rows={boxRows}
            isWorking={() => exiting.current || mustQueue()}
            onSummarize={() => {
              setContext(null);
              runPicked('/compact');
            }}
            onClose={() => setContext(null)}
          />
        ) : null}

        {review ? (
          <MemoryReview
            facts={review}
            onDone={async (keep) => {
              const { model, holdsMoney } = session;
              const from = { inUse: model, carries: session.carries(), holdsMoney };
              for (const f of keep) await saveMemory(session.config, f, from);
              if (keep.length) notice(`Remembered ${keep.length} thing${keep.length === 1 ? '' : 's'}`, 'ok');
              setReview(null);
              setTimeout(() => exit(), 50);
            }}
          />
        ) : null}
      </Inset>
      <Inset hidden={promptHidden}>
        <TurnStatus
          busy={busy}
          waiting={!!approval}
          plan={plan}
          planRows={above.plan}
          frame={frame}
          width={boxWidth}
          status={status}
        />
        <QueuedRows
          {...queued}
          waitsFor={busy ? undefined : queued.waitsFor}
          // An open box has Enter for itself: the row doesn't offer it then.
          goesIn={(boxOpen || editing) && queued.goesIn === 'can' ? undefined : queued.goesIn}
          shown={above.queued}
          width={boxWidth}
        />
      </Inset>

      {!oneShot && !review ? (
        <Box flexDirection="column">
          <Inset hidden={promptHidden}>
            {editing ? (
              <Text color={theme.faint}>
                {editing.title} · {editing.keys}
              </Text>
            ) : null}
            <TextInput
              // A new box per edit, so it opens holding the message; the usual prompt comes back after it as it was.
              key={editing ? `edit:${editing.id}:${editRedraws}` : 'prompt'}
              initialValue={editing ? editing.text : draft.current}
              draft={editing ? undefined : draft}
              active={!boxOpen && phase !== 'remembering'}
              width={boxWidth}
              // Under an open panel a long draft folds to one row, which leaves the panel the rows it was counted.
              maxLines={boxOpen ? 1 : promptLines(rows || 24)}
              maxRows={(rows || 24) - (layout.header ? 1 : 0)}
              onSubmit={editing ? (text) => sendEdit(editing, text) : submitTyped}
              // ↑ in the edit box offers messages only: a command from history is not something to send as one.
              history={editing ? messageHistory : history.current}
              complete={completer}
              onSuggesting={setSuggesting}
              escClears={!busy && !editing && !queued.waitsFor}
              // What is taken back or comes back is for the prompt, never for a box that was lent out.
              recall={queued.labels.length && !editing ? recallQueued : undefined}
              putBack={editing ? undefined : putBack}
              onFindAction={editing ? undefined : findAction}
              // A box that opened with nothing in it has nothing to go back to.
              onEmpty={!editing ? sendIn : editing.text === '' ? () => finishEdit(editing, undefined) : undefined}
              pasteImage={pasteClipboardImage}
              shellPrefix={!editing}
              voice={session.config.voice}
              onDictating={setDictating}
              onSearching={setSearching}
              borderColor={busy ? pulse(frame) : undefined}
              placeholder={
                editing?.placeholder ??
                (busy
                  ? `Type to queue a follow-up…${canStop(phase) ? ' (esc to interrupt)' : ''}`
                  : session.planMode
                    ? 'Describe the change — quail will investigate and propose a plan'
                    : session.mode === 'code'
                      ? 'Ask quail to build, fix or explain something (@ for files, ! for shell)'
                      : session.mode === 'work'
                        ? 'Ask quail to write, edit or research something (@ for files, ! for shell)'
                        : 'Message quail (@ to attach a file, ! for shell)')
              }
            />
          </Inset>
          {suggesting ? null : (
            <StatusBar
              session={session}
              ctxPct={ctxPct}
              tps={lastStats?.tps}
              lastTurn={lastStats?.wall}
              columns={columns || 80}
              rows={layout.statusRows}
              header={layout.header}
              exitArmed={exitArmed}
              modelReady={modelReady}
              frame={frame}
              custom={statusText}
            />
          )}
        </Box>
      ) : null}
    </>
  );

  if (fullscreen) {
    return (
      <Box flexDirection="column" height={rows} width={columns}>
        {layout.header ? <Header session={session} columns={columns || 80} /> : null}
        <ViewportFrame viewportRef={viewportRef} contentRef={contentRef} scroll={scroll}>
          {transcript()}
          {turnView}
        </ViewportFrame>
        <Box flexDirection="column" flexShrink={0}>
          <ScrollHint scroll={scroll} />
          {bottom}
        </Box>
      </Box>
    );
  }

  return (
    <Box flexDirection="column">
      <Static key={transcriptKey(staticKey, items)} items={items}>
        {renderItem}
      </Static>
      <InlineFrame rows={rows || 24} live={turnView} boxOpen={boxOpen || !!review}>
        {bottom}
      </InlineFrame>
    </Box>
  );
}
