import { randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import { compactionPoint } from '../agent/compaction';
import { applySetting } from '../agent/livesettings';
import { type Sender as MessageSender, type Readied, readyMessage, visionRefusal } from '../agent/ready';
import { shownInstead } from '../agent/request';
import { type RefusalReason, STOPPED_BEFORE_SENT, titleFromText, userTurns } from '../agent/revise';
import {
  type AgentEvent,
  type ApprovalAnswer,
  type ApprovalRequest,
  blockedByHook,
  type Session,
} from '../agent/session';
import type { Steering } from '../agent/steer';
import { namedAsRan } from '../agent/storedcall';
import { pipedAlone, typedWords } from '../attachments';
import type { Surface } from '../autonomy/desk';
import type { EffectShown, FileShown } from '../autonomy/effect';
import { isKeptRow } from '../autonomy/glance';
import { type Config, isMode, type Mode, routeModel } from '../config';
import { type Expansion, expandCommand, loadCommands, parseSlash } from '../custom/commands';
import { ownCommands, ownHelp } from '../custom/owncommands';
import { skillMessage, skillSlashName, slashSkills, waitingSkillNotice } from '../custom/skillcommand';
import { loadSkills, scanSkills } from '../custom/skills';
import { approvalArgs } from '../interaction/approvalargs';
import { acceptedAnswers, type ChoiceAnswer, keepsRunning } from '../interaction/approvals';
import { shownPreview } from '../interaction/changepreview';
import { type Changes, fitPatch, readChanges } from '../interaction/changes';
import { COMMAND_DESCRIPTORS } from '../interaction/commands';
import { savedConversation } from '../interaction/lifecycle';
import { type OfferedModels, offeredModels } from '../interaction/modellist';
import { type ReplayBody, replayFrames, withoutOpenCalls } from '../interaction/replay';
import { reviseConversation } from '../interaction/revise';
import { conversationFile, type ShareFormat } from '../interaction/share';
import { PAGE_SHORTCUTS } from '../interaction/shortcuts';
import { type CommandHost, findBuiltin, type PickItem, runCommand, type Tone } from '../interaction/slash';
import { INTERRUPTED } from '../interaction/strip';
import { pinForTurn, readyOn, turnOf } from '../interaction/turnpins';
import { offeredLevels, type ThinkLevel } from '../llm/thinklevels';
import { mcpPromptCommands } from '../mcp';
import { expandPromptCommand, promptCommandNamed } from '../mcp/prompts';
import {
  cancelCapture,
  captureNotice,
  flushCapture,
  liveSource,
  reassignCapture,
  scheduleCapture,
} from '../memory/capture';
import { letGoOfModel } from '../models/inuse';
import { createSession } from '../modes';
import { settingsProblems } from '../settings';
import { autoModeWarning } from '../startup';
import * as store from '../store/db';
import { imageIds } from '../store/images';
import { sessionContext } from '../telemetry/contextbreakdown';
import { briefingPrompt } from '../today';
import type { ToolDef, ToolResult } from '../tools/registry';
import { inOneLine, nameInOneLine, writtenOut } from '../util/text';
import { unlessStopped } from '../util/unlessstopped';
import { within } from '../util/within';
import type { ClientId } from './asked';
import { DecisionBroker } from './broker';
import { isDataRequest, settingRefusal } from './data';
import {
  type Input,
  inputToSave,
  isUnwritten,
  queueLabel,
  queueToSave,
  type Sender,
  savedQueue,
  sentAtThisMac,
  sentBy,
  sharedQueue,
  stillWaiting,
} from './input';
import { MockupBridge, type MockupRequest } from './mockuplink';
import type { ErrorCode } from './protocol/errors';
import { type Frame, isAssistantRequest, isPicturesRequest, isVoiceRequest } from './protocol/frames';
import type { Method } from './protocol/intents';
import type { ContextFigures, MethodResult, SessionSnapshot } from './protocol/results';
import { MAX_FRAME_BYTES, REPLY_OVERHEAD_BYTES } from './protocol/version';
import { type MeshServed, ViewerBridge, type ViewerRequest } from './viewerlink';

type RequestFrame = Extract<Frame, { kind: 'request' }>;
type EventFrame = Extract<Frame, { kind: 'event' }>;
type Controller = NonNullable<EventFrame['controller']>;

/**
 * The most output one tool result may carry in an event frame. A frame is capped at 1 MiB by the protocol, and a
 * single read or command could otherwise exceed it; the model has already seen the full output, the app shows this.
 */
export const OUTPUT_LIMIT_CHARS = 16_384;

export interface HostOptions {
  config: Config;
  /**
   * Every frame the host emits (replies and events). The caller hands them to the transport. `replayed` marks a line of
   * the saved conversation, which shows what happened earlier and is no news.
   */
  send: (frame: Frame, o?: { replayed: boolean }) => void;
  /**
   * Where a client.effect frame goes: only to the client whose request ran the command that caused it, named by that
   * request's id. The hub supplies it, because a conversation can be followed by several devices and a copy to the
   * clipboard, a saved file or a page change belongs to the one the owner typed on. Absent (one client, the terminal
   * and the desktop app's own pipe): the effect goes through `send` like any frame.
   */
  sendEffect?: (frame: Frame, requestId: string) => void;
  /**
   * The id a client gave its request, by the id the request has here, once that client has gone and so never gets the
   * reply (a page that was loaded again); undefined while it is there. Absent (one client): it always is.
   */
  leftBehind?: (requestId: string) => string | undefined;
  /**
   * The id a client gave a request, by the one the request has here (SessionHub.renamed). It is saved with a message
   * that waits (Input.asked). Absent for a client that is alone with the host: it can't ask what became of a request.
   */
  clientsId?: (requestId: string) => string | undefined;
  /**
   * Where the owner is who made a request, by the id it has here: which settings a command of theirs may save goes by
   * that. Unsaid: whoever isn't at this machine (Sender) has confirmed nothing.
   */
  surfaceOf?: (requestId: string) => Surface | undefined;
  /** Defaults to a broker with no deadline, whose expired decisions (when one is set) are reported as approval.expired. */
  broker?: DecisionBroker;
  /** Builds today's briefing prompt (session.open with today). Defaults to quail today's; the tests pass their own. */
  briefing?: typeof briefingPrompt;
  /**
   * The clients that follow this conversation. Only the session hub passes it, and only then is the conversation's 3D
   * viewer linked to its clients (viewerlink.ts): the stdio helper's app has no viewer.
   */
  viewers?: () => readonly ClientId[];
  /**
   * Called when the conversation goes on with other tools (a mode change builds it a new session). The hub passes it
   * to stop the MCP servers that only the old tools needed.
   */
  toolsReplaced?: () => void;
  /**
   * Opens a copy of the conversation (/fork) beside it, as one that clients can attach to, with `said` as its newest
   * line. Resolves to why it can't, or to undefined once it is open. Only the hub, which runs many conversations,
   * passes it.
   */
  openCopy?: (copy: Session, said: string) => Promise<string | undefined>;
  /**
   * The session for the saved conversation this host is about to open, made already: the copy /fork made, which has
   * what its row doesn't say (auto, the thinking level, the prompt as it was sent).
   */
  ready?: Session;
  /**
   * How to set a provider's key where this engine runs (src/llm/keyadvice.ts). Only quail web passes it, whose pages
   * take no key: /connect answers with it. Absent, /connect asks the client to open its own place for keys.
   */
  keyAdvice?: (provider: string) => string;
  /**
   * The ids of the models this engine offers, for checking the model a session.open names (`wanted`: that model and
   * the name a profile routes it to). Defaults to the shared list (src/interaction/modellist.ts); the tests pass
   * their own.
   */
  offeredModels?: (config: Config, wanted: string[]) => Promise<OfferedModels>;
  /** How long an open waits for that list before it is refused. Defaults to MODEL_CHECK_MS. */
  modelCheckMs?: number;
}

/**
 * How long session.open waits for the model list. Reading it can mean two catalogue requests of up to 15 s each; an
 * open that hangs that long looks broken, so past this it is refused with a sentence that says to try again.
 */
export const MODEL_CHECK_MS = 5000;

type ErrorBody = { code: ErrorCode; message: string };

/** What a request produced: a result, or an error. `after` runs once the reply is sent (a turn starts then). */
type Served = { ok: true; result: MethodResult<Method>; after?: () => void } | { ok: false; error: ErrorBody };

type CallStart = Extract<AgentEvent, { type: 'tool_start' }>;

/**
 * How long a Stop may name the turn that ended for the running one's message: enough for one pressed as the one became
 * the other. A page that was offline sends its Stop again much later, when the owner may have asked for other work.
 */
const STOP_CARRIES_MS = 5000;

/** One turn in flight: its id, the signal that interrupts it, and the promise that settles when it has ended. */
interface RunningTurn {
  turnId: string;
  /** The images its message is sent with, for a page to read before the message is in the conversation. */
  images?: string[];
  controller: AbortController;
  done: Promise<void>;
  /** The message it ends for, taken out of the queue at a step (SessionHost.steering): it starts the next turn. */
  endsFor?: Input;
  /** The turn before it, when that ended for this one's message: a Stop may name that one `until` then (interrupt). */
  carriesOn?: { turnId: string; until: number };
  /** The call that is running now, so a replay can show it as running. */
  call?: CallStart;
  /** How far the model has read the request that is out, for the same reason: only the next batch would say it again. */
  reading?: Extract<AgentEvent, { type: 'reading' }>;
}

/** A command as its client sent it, and the request it came with. */
interface SentCommand extends Pick<Input, 'images' | 'asked' | 'atThisMac'> {
  line: string;
  requestId: string;
  /** Another engine had taken it when Stop came to hand it back (interrupt), so it can't be said to be unsent. */
  takenElsewhere?: boolean;
}

/** The one conversation this host serves. */
interface Live {
  session: Session;
  /** Event frames sent so far for this session; the next one carries seq + 1. */
  seq: number;
  /** Turns started so far; the next turn is `t${turns + 1}`. */
  turns: number;
  turn?: RunningTurn;
  /**
   * Commands that are changing the conversation right now (/compact while its summary is written, /rewind while the
   * files go back): the controller Stop aborts, what the command is doing, and a promise that settles when it has
   * ended. Like a running turn they hold the conversation: a message waits or is refused, and nothing else may cut or
   * rewrite it. `input` is the command whose message is being written (SessionHost.write): no client lists it as
   * waiting, and it is saved ahead of the queue, so it waits in the conversation when the engine stops.
   */
  working: Map<AbortController, { phase: WorkingPhase; input?: Input; ended: Promise<void>; end: () => void }>;
  /** The commands whose message is being written for the client that sent it (write), by what stops it. */
  writing: Map<AbortController, SentCommand>;
  /** What to say of each copy a client was asked to make, by its id, until the client says its clipboard took it. */
  copies: Map<string, string>;
  /**
   * Messages sent with `queue: true` while a turn ran, oldest first; each runs when the turn before it ends. Saved
   * with the conversation, so what a stopped turn left waiting is offered again when it is next opened.
   */
  queue: Input[];
  /**
   * The queued message (Input.id) that a client sent into the running turn, and who did: it goes at the turn's next
   * step, or first of all when the turn ends before that. Not saved: it still waits until then.
   */
  next?: { id: string; sender: Sender };
  /**
   * The saved conversation that keeps the queue (Session.savedUid; after /clear the cleared one, until the new one is
   * saved), and the messages in it (Input.id) when this engine last read or wrote it: what tells one that another
   * engine sent or queued since from one that was here all along.
   */
  queueSaved: { uid: string | undefined; ids: ReadonlySet<string> };
  /** The conversation is closing or closed (retire): what waits is saved with it, and nothing may start in it. */
  closing: boolean;
  /** Settles once a closing conversation is saved. */
  retired?: Promise<void>;
  /** Prompts a slash command is waiting on (pick or confirm), by id, with the values they offered. */
  prompts: Map<
    string,
    {
      offered: Set<string>;
      resolve: (value: string | undefined) => void;
      requested: Extract<Controller, { kind: 'prompt.requested' }>;
    }
  >;
  /** The approval.requested frames still waiting for an answer, by decision id, so a replay can show them again. */
  approvals: Map<string, { turnId: string; requested: Extract<Controller, { kind: 'approval.requested' }> }>;
  /** The model and context figures the clients have: from the open reply or the last status.changed frame. */
  told: ToldStatus;
}

type ToldStatus = ContextFigures & { model: string; think: Session['think']; thinkLevels: ThinkLevel[] };

/**
 * A session's context figures. The window is `[context]` for the session's model (or the smaller one its server named
 * when it refused a request), the number every budget and compaction decision is made from; the engine asks no server
 * for another. One that is not a whole number above zero is not a window a meter can draw, so it is left out with the
 * compaction point, never replaced by a default.
 */
export function contextFigures(
  session: Pick<Session, 'lastPromptTokens' | 'numCtx' | 'contextBudget' | 'config'>,
): ContextFigures {
  const used = Math.round(session.lastPromptTokens);
  const contextUsed = Number.isSafeInteger(used) && used > 0 ? used : 0;
  const limit = session.numCtx;
  if (!Number.isSafeInteger(limit) || limit <= 0) return { contextUsed };
  const compactAt = compactionPoint(session.contextBudget, session.config.compaction);
  return { contextUsed, contextLimit: limit, ...(compactAt === undefined ? {} : { contextCompactAt: compactAt }) };
}

/** The levels `session`'s model takes, as a fresh array: offeredLevels may share one, and frames and comparisons keep theirs. */
const levelsOf = (session: Session): ThinkLevel[] => [...offeredLevels(session.config, session.model)];

const toldStatus = (session: Session): ToldStatus => ({
  model: session.model,
  think: session.think,
  thinkLevels: levelsOf(session),
  ...contextFigures(session),
});

const sameStatus = (a: ToldStatus, b: ToldStatus): boolean =>
  a.model === b.model &&
  a.think === b.think &&
  a.thinkLevels.length === b.thinkLevels.length &&
  a.thinkLevels.every((level, i) => level === b.thinkLevels[i]) &&
  a.contextUsed === b.contextUsed &&
  a.contextLimit === b.contextLimit &&
  a.contextCompactAt === b.contextCompactAt;

/**
 * The events of a turn after which the context figures may differ from what the clients were told. A `request` is
 * sent after anything the engine dropped to make room for it; an `assistant` event follows the server's count of
 * the prompt and the reply; `compacted` follows a summary; `escalated` moves the turn to a model with another
 * window. A `request` event's own `promptTokens` is an estimate made before the server counted anything, and is
 * never the count: on the development Mac it runs about 1.2 times the measured one.
 */
const MAY_CHANGE_CONTEXT: ReadonlySet<AgentEvent['type']> = new Set(['request', 'assistant', 'compacted', 'escalated']);

/** What the session hub reads about the conversation a host serves. */
export interface HostInfo {
  sessionId: string;
  mode: Mode;
  model: string;
  title: string | null;
  cwd: string;
  busy: boolean;
  /** An approval or a question waits for the owner. */
  waiting: boolean;
}

/**
 * Serves the app's requests for one conversation (one helper per live conversation) and streams the engine's events
 * back as frames. It runs turns with createSession and Session.run directly, never the terminal bootstrap, so the
 * helper shares the engine without the terminal UI.
 *
 * Three facts keep an app's click from running a tool it didn't mean to allow. The host offers exactly the answers the
 * terminal offers for a request (acceptedAnswers), and the broker accepts only an offered answer, once. And `interactive: true` is passed to run only while this host can take an answer, which is always the case
 * here: an approval is only ever asked of a live client.
 */
export class SessionHost {
  private readonly config: Config;
  private readonly send: HostOptions['send'];
  private readonly sendEffect?: (frame: Frame, requestId: string) => void;
  /** See HostOptions. */
  private readonly clientsId: (requestId: string) => string | undefined;
  private readonly surfaceOf?: HostOptions['surfaceOf'];
  private readonly leftBehind: (requestId: string) => string | undefined;
  /** See HostOptions.toolsReplaced. */
  private readonly toolsReplaced?: () => void;
  /** See HostOptions.openCopy. */
  private readonly openCopy?: HostOptions['openCopy'];
  /** See HostOptions.ready. Used once: after a close the saved row may say more than this session does. */
  private ready?: Session;
  private readonly briefing: typeof briefingPrompt;
  private readonly broker: DecisionBroker;
  /** The link between the conversation's 3D viewer and the clients; absent outside the hub. */
  private readonly viewer?: ViewerBridge;
  /** The link between the conversation's mockups and the clients' Mockups panes; absent outside the hub. */
  private readonly mockups?: MockupBridge;
  private readonly offeredModels: (config: Config, wanted: string[]) => Promise<OfferedModels>;
  private readonly modelCheckMs: number;
  /** Whether the session hub runs this host, so its clients are quail's own pages. */
  private readonly hubServed: boolean;
  private readonly keyAdvice?: HostOptions['keyAdvice'];
  /** An open is being served: it holds the one conversation slot before `live` is set, so a second is busy. */
  private opening = false;
  private live?: Live;
  /** This host among all that may have a conversation open, in this process and others (store.noteOpen). */
  private readonly engine = randomUUID();

  constructor(o: HostOptions) {
    this.config = o.config;
    this.send = o.send;
    if (o.sendEffect) this.sendEffect = o.sendEffect;
    this.leftBehind = o.leftBehind ?? (() => undefined);
    this.clientsId = o.clientsId ?? (() => undefined);
    this.surfaceOf = o.surfaceOf;
    if (o.toolsReplaced) this.toolsReplaced = o.toolsReplaced;
    if (o.openCopy) this.openCopy = o.openCopy;
    if (o.ready) this.ready = o.ready;
    this.briefing = o.briefing ?? briefingPrompt;
    const viewers = o.viewers;
    this.hubServed = viewers !== undefined;
    if (o.keyAdvice) this.keyAdvice = o.keyAdvice;
    if (viewers)
      this.viewer = new ViewerBridge({
        emit: (controller) => {
          if (this.live) this.emitController(this.live, undefined, controller);
        },
        session: () => this.live?.session,
        viewers,
      });
    if (viewers)
      this.mockups = new MockupBridge({
        emit: (controller) => {
          if (this.live) this.emitController(this.live, undefined, controller);
        },
        session: () => this.live?.session,
        viewers,
      });
    this.offeredModels = o.offeredModels ?? offeredModels;
    this.modelCheckMs = o.modelCheckMs ?? MODEL_CHECK_MS;
    this.broker =
      o.broker ??
      new DecisionBroker({
        onExpired: ({ sessionId, decisionId }) =>
          this.emitControllerFor(sessionId, { kind: 'approval.expired', decisionId }),
      });
  }

  /**
   * Serve one request. Always sends exactly one reply for frame.requestId, ok or error, and never throws. `client` is
   * which of its `viewers` the hub has it from.
   */
  async handle(frame: RequestFrame, sender: Sender = {}, client: ClientId = 0): Promise<void> {
    let served: Served;
    try {
      served = await this.serve(frame, sender, client);
    } catch (e) {
      // A session.open that names a conversation whose saved messages cannot be read is answered with the store's
      // own sentence, alone: the conversation is not opened, and the open's slot is free again.
      const message =
        e instanceof store.DamagedSession ? e.message : `The helper could not finish that: ${messageOf(e)}`;
      served = { ok: false, error: { code: 'unavailable', message } };
    }
    try {
      this.reply(frame.requestId, served);
      if (served.ok) served.after?.();
    } catch {
      // The pipe to the app is gone; the transport reports that. Nothing here can answer it.
    }
  }

  /**
   * Interrupt, cancel decisions, save and forget the session. Called when the app goes away, so nothing is sent to
   * a client here.
   */
  async closeAll(): Promise<void> {
    const live = this.live;
    if (!live) return;
    await this.retire(live);
    // The process may exit right after this: the replies to commands that waited for the save go out first.
    await new Promise((resolve) => setImmediate(resolve));
    this.forget(live);
  }

  private async serve(frame: RequestFrame, sender: Sender, client: ClientId): Promise<Served> {
    if (frame.method === 'session.open') return this.open(frame.params);
    if (frame.method === 'command.list') {
      const { sessionId } = frame.params;
      // The one client of this host is the app that started it, on this machine.
      if (sessionId === undefined) return ok<'command.list'>(commandList(undefined, true));
      const live = this.liveFor(sessionId);
      return live ? ok<'command.list'>(commandList(live.session.cwd, true)) : notFound();
    }
    if (
      frame.method === 'session.live' ||
      frame.method === 'session.attach' ||
      frame.method === 'request.outcome' ||
      frame.method === 'sessions.seen' ||
      frame.method === 'viewer.mesh' ||
      frame.method === 'image.read' ||
      isDataRequest(frame) ||
      isVoiceRequest(frame) ||
      isAssistantRequest(frame) ||
      isPicturesRequest(frame)
    ) {
      return failure('unavailable', 'Only the session hub (quail web) serves that.');
    }
    const live = this.liveFor(frame.params.sessionId);
    if (!live) return notFound();
    switch (frame.method) {
      case 'session.snapshot':
        return this.snapshot(live);
      case 'session.share':
        // As /export, which waits for idle: mid-turn the document would stop before the answer being written.
        if (live.turn) return busy('Wait for the answer to finish, then share.');
        return shared(live.session, frame.params.format);
      case 'session.close':
        return this.close(live);
      case 'session.diff':
        // As /diff, which does not wait for idle: mid-turn it shows what the turn has changed so far.
        return changesOf(live.session, frame.params.scope);
      case 'session.context':
        // As /context, which does not wait for idle: mid-turn it counts what the conversation holds so far. Otherwise
        // with what another window added, as /compact takes that in before it looks for something to take out.
        this.catchUp();
        return contextOf(live.session);
      case 'session.revise':
        return this.revise(live, frame.params, sender, frame.requestId);
      case 'turn.submit':
        return this.submit(
          live,
          {
            text: frame.params.text,
            images: frame.params.images,
            spoken: frame.params.spoken,
            mentions: sender,
            ...sentAtThisMac(sender),
            asked: this.clientsId(frame.requestId),
          },
          frame.params.queue,
        );
      case 'turn.interrupt':
        return this.interrupt(live, frame.params.turnId);
      case 'session.setAuto':
        return this.setAuto(live, frame.params.auto);
      case 'decision.answer':
        return this.decide(live.session.id, frame.params);
      case 'queue.recall':
        return this.recall(live, 'index' in frame.params ? frame.params : undefined);
      case 'queue.send':
        return this.sendQueued(live, frame.params, sender);
      case 'command.invoke':
        return this.invoke(live, frame.params, sender, frame.requestId);
      case 'copy.done':
        return this.copied(live, frame.params.copyId);
      case 'prompt.answer':
        return this.answerPrompt(live, frame.params.promptId, frame.params.value);
      case 'viewer.snapshot':
      case 'viewer.camera':
      case 'viewer.clip':
      case 'viewer.select':
      case 'viewer.flag':
        return this.viewerRequest(frame, client);
      case 'mockup.html':
      case 'mockup.picture':
      case 'mockup.open':
      case 'mockup.pick':
      case 'mockup.point':
      case 'mockup.keep':
        return this.mockupRequest(frame, client);
    }
  }

  private mockupRequest(frame: MockupRequest, from: ClientId): Promise<Served> | Served {
    if (!this.mockups) return failure('unavailable', 'Only the session hub (quail web) serves mockups.');
    return this.mockups.handle(frame, from);
  }

  private viewerRequest(frame: ViewerRequest, from: ClientId): Served {
    if (!this.viewer) return failure('unavailable', 'Only the session hub (quail web) serves the 3D viewer.');
    return this.viewer.handle(frame, from);
  }

  /** The open part as one binary message for a hub client that can take `maxBytes` (see ViewerBridge.mesh). */
  viewerMesh(maxBytes: number | undefined): MeshServed {
    if (!this.viewer || !this.live)
      return { ok: false, error: { code: 'notFound', message: 'No conversation is open.' } };
    return this.viewer.mesh(maxBytes);
  }

  /**
   * Opens the one conversation. Checking the model waits on the model list, so the slot is claimed before that
   * wait: a second open arriving meanwhile is answered busy, where it would otherwise open a second session and
   * orphan the first.
   */
  private async open(params: Extract<RequestFrame, { method: 'session.open' }>['params']): Promise<Served> {
    if (this.live || this.opening) {
      return busy('A conversation is already open in this helper. Close it before opening another.');
    }
    this.opening = true;
    try {
      return await this.openClaimed(params);
    } finally {
      this.opening = false;
    }
  }

  private async openClaimed(params: Extract<RequestFrame, { method: 'session.open' }>['params']): Promise<Served> {
    if (!isDirectory(params.cwd)) {
      return failure('notFound', `The folder ${params.cwd} does not exist. Choose an existing folder.`);
    }
    const resumed = resumedSession(params);
    if (resumed === null)
      return failure('notFound', `No session matches ${params.resume}. Check the id and try again.`);

    const mode: Mode = params.today ? 'chat' : (params.mode ?? savedMode(resumed?.mode) ?? 'chat');
    const modeDefault = routeModel(this.config, this.config.models[mode]);
    const refusal = params.model === undefined ? undefined : await this.modelRefusal(params.model, modeDefault);
    if (refusal) return refusal;
    const model = routeModel(this.config, params.model ?? resumed?.model ?? modeDefault);
    const { ready } = this;
    this.ready = undefined;
    const session =
      ready && ready.id === resumed?.id
        ? ready
        : createSession({
            config: this.config,
            mode,
            cwd: params.cwd,
            model,
            ...savedConversation(resumed),
            // The page draws cards. The Mac app, which the stdio helper serves, has none.
            drawsCards: this.hubServed,
          });
    // Messages that were waiting when it closed wait again, and only the owner sends them.
    const queue = keptQueue(resumed?.queued ?? null);
    const live: Live = {
      session,
      seq: 0,
      turns: 0,
      working: new Map(),
      writing: new Map(),
      copies: new Map(),
      queue,
      queueSaved: { uid: session.savedUid, ids: savedIds(queue) },
      closing: false,
      prompts: new Map(),
      approvals: new Map(),
      told: toldStatus(session),
    };
    this.live = live;
    // Other engines on the conversation know of this one from now on (store.noteOpen).
    this.syncQueue(live);
    // The briefing answers from the data it gathers: no search before it, though the model may still make one.
    if (params.today && session.grounding === 'always') session.grounding = 'auto';
    // auto and planMode go with the reply because the app has to show auto mode from the start: with autoApprove
    // set, code mode edits files without an approval. Later changes arrive as `mode` events.
    const reply = {
      sessionId: session.id,
      cwd: session.cwd,
      mode: session.mode,
      model: session.model,
      title: session.title,
      auto: session.auto,
      planMode: session.planMode,
      // 1.9: the Thinking menu from the start; changes arrive as status.changed frames.
      think: session.think,
      thinkLevels: levelsOf(session),
      // The context meter's window from the start; the count follows with each request (see ContextFigures).
      ...contextFigures(session),
      // The app posts its own notifications; these say when it should (see the app's NotifyPrefs).
      notify: { on: this.config.ui.notify, afterSeconds: this.config.ui.notifyAfter },
    };
    // The viewer is linked once the reply is out, which is when the hub starts sending this conversation's frames.
    const linkViewer = () => {
      this.viewer?.follow(session.viewer3d);
      this.mockups?.follow(session.mockups);
    };
    // A new conversation says what in the project waits for /trust, as the terminal does when it starts. One opened
    // again (the server restarted, or it was closed for being idle) said so when it was new.
    const begin = () => {
      linkViewer();
      this.tellSettingsProblems(live);
      const { untrusted } = session.settings;
      if (untrusted) this.emitEvent(live, undefined, { type: 'notice', text: untrusted });
    };
    if (params.today)
      return ok<'session.open'>(reply, () => {
        begin();
        this.startBriefing(live);
      });
    if (!resumed) return ok<'session.open'>(reply, begin);
    // The earlier conversation follows the reply as event frames, so the app window shows it. They go after the
    // reply, which the app needs first to know the session id.
    return ok<'session.open'>({ ...reply, resumed: true }, () => {
      linkViewer();
      this.replayInto(live);
      this.tellSettingsProblems(live);
      if (live.queue.length) this.emitController(live, undefined, queueFrame(live));
    });
  }

  /**
   * Why a conversation can't open on the model a client named, or undefined when it can: the mode's own default, or
   * a model the list offers (by its name or the name a profile routes it to).
   *
   * This is an early, clear refusal for a mistyped or unavailable model, in place of a failure on the first message.
   * It is not a boundary: `/model <name>` takes any name and a resumed conversation keeps its saved one, both
   * unchecked. That is safe because a model name only routes: to a provider in config.toml, or to Ollama. It cannot
   * name a host, a path or a command.
   *
   * It fails closed all the same. A list that can't be read, in time or in full, refuses the open with a sentence
   * that says so, where "does not offer" would be wrong about a model in a catalogue that was offline.
   */
  private async modelRefusal(model: string, modeDefault: string): Promise<Served | undefined> {
    const routed = routeModel(this.config, model);
    if (routed === modeDefault) return undefined;
    const unread = (how: string) =>
      failure('unavailable', `The model list could not be read ${how}, so ${model} could not be checked. Try again.`);
    let offered: OfferedModels | undefined;
    try {
      offered = await within(this.modelCheckMs, this.offeredModels(this.config, [model, routed]));
    } catch {
      return unread('in full');
    }
    if (!offered) return unread('in time');
    if (offered.ids.includes(model) || offered.ids.includes(routed)) return undefined;
    if (offered.incomplete) return unread('in full');
    return failure('invalid', `This engine does not offer the model ${model}. Choose one from the model list.`);
  }

  /**
   * Runs today's briefing as the conversation's first turn. Gathering its data can take many seconds (the Calendar and
   * Reminders answer when they like), so it is part of the turn: the page shows it working, and Stop ends it.
   */
  private startBriefing(live: Live): void {
    const name = "Today's briefing";
    const gather = async () => {
      try {
        return await this.briefing(this.config, live.session);
      } catch (e) {
        throw new Error(`Today's briefing could not gather its data: ${messageOf(e)}`);
      }
    };
    const turn = this.newTurn(live);
    turn.done = this.runTurn(live, turn, { text: '', label: name }, gather);
  }

  private snapshot(live: Live): Served {
    return ok<'session.snapshot'>(this.snapshotOf(live));
  }

  /** The conversation's status, whether it is held, and the decisions waiting: session.snapshot's result. */
  private snapshotOf(live: Live): SessionSnapshot {
    const { session } = live;
    return {
      sessionId: session.id,
      cwd: session.cwd,
      mode: session.mode,
      model: session.model,
      title: session.title,
      auto: session.auto,
      planMode: session.planMode,
      // 1.9: so a client that attaches late draws the Thinking menu without waiting for a change.
      think: session.think,
      thinkLevels: levelsOf(session),
      ...contextFigures(session),
      ...busyFields(live, held(live)),
      pendingDecisions: this.broker.pending(session.id),
      // 1.4: so a client that attaches late draws the 3D viewer's scene without waiting for it to change.
      ...(this.viewer ? { viewer: this.viewer.state() } : {}),
      // 1.9: so a client that attaches late shows the Mockups pane without waiting for a change.
      ...(this.mockups ? { mockups: this.mockups.state() } : {}),
    };
  }

  private submit(live: Live, input: Input, queue = false): Served {
    if (held(live) && queue) {
      live.queue.push(joining(input));
      return ok<'turn.submit'>({ queued: true }, () => this.queueChanged(live));
    }
    if (live.turn) return busy('A turn is already running. Wait for it to finish, or interrupt it.');
    if (live.working.size) return busy('quail is busy with a command. Wait for it to finish, then send the message.');
    if (live.closing) return failure('unavailable', CLOSING);
    const turn = this.newTurn(live);
    // The reply goes out before the turn starts, so the app always sees the turn's id before its first event.
    return ok<'turn.submit'>({ turnId: turn.turnId }, () => {
      turn.done = this.runTurn(live, turn, input);
    });
  }

  private newTurn(live: Live, carriesOn?: string): RunningTurn {
    live.turns += 1;
    const turnId = `t${live.turns}`;
    const turn: RunningTurn = { turnId, controller: new AbortController(), done: Promise.resolve() };
    if (carriesOn) turn.carriesOn = { turnId: carriesOn, until: Date.now() + STOP_CARRIES_MS };
    live.turn = turn;
    return turn;
  }

  /**
   * Start a turn now, from the queue or a command (/retry); a message while one runs joins the queue. One that was
   * `stopped` on its way ends as it starts, as a turn does that is stopped before the model answers. Returns the turn's
   * id, or undefined when the message waits, or when the conversation closed while a command got it ready: a turn there
   * would change files with nobody to see it. Only a stopped one still goes, as its conversation was cut for it.
   * `carriesOn` is the turn that ended for this message (RunningTurn).
   */
  private startTurn(
    live: Live,
    input: Input,
    { stopped, carriesOn }: { stopped?: AbortSignal; carriesOn?: string } = {},
  ): string | undefined {
    if (live.closing && !stopped?.aborted) return;
    if (held(live)) {
      live.queue.push(joining(input));
      this.queueChanged(live);
      return;
    }
    const turn = this.newTurn(live, carriesOn);
    if (stopped?.aborted) turn.controller.abort();
    turn.done = this.runTurn(live, turn, input);
    return turn.turnId;
  }

  /**
   * A queued message comes back to the composer: the newest (the terminal's ↑ on a queued message), or the one the
   * client names by its place and its words, to edit or to drop. Messages only ever leave the queue (a turn starts, a
   * recall) or join it at the end, so a message the client saw at `index` is there or before it; the nearest with its
   * words is the one, and none at all means it has gone to quail already.
   */
  private recall(live: Live, at?: QueuedName): Served {
    const isListed = queuedIndex(live.queue, at) !== undefined;
    // One that another engine on the same conversation sent has gone to quail too.
    this.refreshQueue(live);
    const index = queuedIndex(live.queue, at);
    if (index === undefined && !isListed) return ok<'queue.recall'>({ text: null });
    const input = index === undefined ? undefined : this.take(live, index);
    if (!input) return ok<'queue.recall'>({ text: null }, () => this.takenElsewhere(live));
    input.writing?.abort();
    // Only what the owner typed comes back: what quail wrote would be sent as their words, and read for mentions.
    const text = input.line ?? (input.mentions ? input.text : '');
    return ok<'queue.recall'>({ text, ...(input.images ? { images: input.images } : {}) }, () => {
      this.queueChanged(live);
      this.dropUnsaid(live);
    });
  }

  /**
   * Runs the queued message the client names now, whole as it was queued: a message a stopped turn left waiting goes
   * only when the owner says so. Those held back together with it follow it, as after any turn. They go on this client's
   * word too, so each attaches no more than this client may.
   */
  private async sendQueued(live: Live, at: QueuedName, sender: Sender): Promise<Served> {
    if (live.turn && !live.closing) return this.sendIn(live, live.turn, at, sender);
    if (held(live)) return busy('Quail is working. The message is sent when it is done.');
    // It still waits: the close has saved it, or is about to.
    if (live.closing) return failure('unavailable', CLOSING);
    // Another engine on the same conversation may have sent it already, or be sending it now.
    const isListed = queuedIndex(live.queue, at) !== undefined;
    const isTurnShown = this.showNews(live);
    const index = queuedIndex(live.queue, at);
    if (index === undefined) {
      const after = isListed && !isTurnShown ? () => this.takenElsewhere(live) : undefined;
      return ok<'queue.send'>({ turnId: null }, after);
    }
    const named = live.queue[index];
    if (named.writing) return busy(`${nameInOneLine(at.text)} is still being prepared. Send it again in a moment.`);
    const followersGo = () => letFollowersGo(live, named, sender);
    if (isUnwritten(named)) {
      live.queue[index] = sentBy(named, sender);
      return this.writeWaiting(live, index, followersGo);
    }
    const input = this.takeToSend(live, index);
    if (!input) return ok<'queue.send'>({ turnId: null }, () => this.takenElsewhere(live));
    followersGo();
    const turn = this.newTurn(live);
    return ok<'queue.send'>({ turnId: turn.turnId }, () => {
      this.queueChanged(live);
      turn.done = this.runTurn(live, turn, goesBy(input, sender));
    });
  }

  /**
   * Sends the queued message the client names into the running turn, which ends for it at its next step (steering). Until
   * then it waits as before, and can be taken back. Pressed again it is the same press, and of several the last one goes.
   */
  private sendIn(live: Live, { controller }: RunningTurn, at: QueuedName, sender: Sender): Served {
    if (controller.signal.aborted) return busy('Quail is stopping. Send the message once it has stopped.');
    const isListed = queuedIndex(live.queue, at) !== undefined;
    // Another engine on the same conversation may have sent it already.
    this.refreshQueue(live);
    const index = queuedIndex(live.queue, at);
    const named = index === undefined ? undefined : live.queue[index];
    if (!named?.id) {
      return ok<'queue.send'>({ turnId: null }, isListed ? () => this.takenElsewhere(live) : undefined);
    }
    if (isUnwritten(named) && !named.writing) {
      const { cmd } = parseSlash(named.line);
      return busy(`${cmd} has to be prepared first, so it can't go in now. Send it once quail is done.`);
    }
    live.next = { id: named.id, sender };
    return ok<'queue.send'>({ turnId: null, next: true }, () => this.queueChanged(live));
  }

  /** What a running turn asks at each step about the message that was sent into it (Live.next). */
  private steering(live: Live, turn: RunningTurn): Steering {
    const isReady = () => {
      const index = nextIndex(live);
      return index !== undefined && !isUnwritten(live.queue[index]);
    };
    return {
      waits: isReady,
      take: () => {
        if (!isReady()) return false;
        // Another engine on the same conversation may have sent or dropped it meanwhile.
        this.refreshQueue(live);
        turn.endsFor = this.takeNext(live);
        this.queueChanged(live);
        return turn.endsFor !== undefined;
      },
    };
  }

  /** Takes the message that was sent into the turn out of the queue, as its sender sends it. */
  private takeNext(live: Live): Input | undefined {
    const { next } = live;
    const index = nextIndex(live);
    live.next = undefined;
    if (!next || index === undefined) return undefined;
    const named = live.queue[index];
    const input = this.takeToSend(live, index);
    if (!input) return undefined;
    if (named.heldWith) letFollowersGo(live, named, next.sender);
    return goesBy(input, next.sender);
  }

  /** The message the owner pressed is in no list any more, and no turn shows where it went (take). */
  private takenElsewhere(live: Live): void {
    this.queueChanged(live);
    this.emitEvent(live, undefined, { type: 'notice', text: TAKEN_ELSEWHERE, tone: 'info' });
  }

  /**
   * Writes the message of a waiting command that came back unwritten with a saved conversation, as its engine had
   * stopped meanwhile, and runs it. It holds the conversation until then. One that fails or is stopped goes on waiting
   * for the owner in its place, as no page has its line any more. `followersGo` lets those held back with it follow it.
   */
  private async writeWaiting(live: Live, index: number, followersGo = () => {}): Promise<Served> {
    const [waiting] = live.queue.splice(index, 1);
    const { cmd } = parseSlash(waiting.line ?? '');
    const writing = new AbortController();
    this.prepare(live, writing, 'preparing', { ...waiting, writing });
    this.queueChanged(live);
    const work = this.writerOf(live, waiting.line ?? '');
    const written = work ? await writtenBy(work, writing.signal) : { error: this.unknownCommand(live, cmd) };
    if (live.closing) {
      this.release(live, writing);
      return failure('cancelled', closedBefore(cmd));
    }
    const input = live.working.get(writing)?.input;
    this.release(live, writing);
    const message = written && 'text' in written ? written : undefined;
    if (input && !message) {
      const { writing: _ended, ...again } = input;
      live.queue.splice(index, 0, ...heldBack([again]));
      this.queueChanged(live);
      this.freed(live, writing.signal.aborted);
      return notWritten(cmd, written);
    }
    const goes = input && message && this.claimToSend(live, asWritten(input, message));
    // Another engine sent or dropped it meanwhile.
    if (!goes) {
      this.freed(live, false);
      return ok<'queue.send'>({ turnId: null });
    }
    this.sayOf(live, message);
    followersGo();
    return ok<'queue.send'>({ turnId: this.startTurn(live, goes) ?? null });
  }

  /**
   * The reply to an earlier request, by the id its page gave it, when the message it brought still waits here or is a
   * command being prepared. For a page whose reply was lost with the engine that owed it.
   */
  waitsFor(asked: string): MethodResult<'turn.submit'> | MethodResult<'command.invoke'> | undefined {
    if (!this.live) return;
    // Another engine on the same conversation may have sent it.
    this.refreshQueue(this.live);
    const input = [...beingWritten(this.live), ...this.live.queue].find((waiting) => waiting.asked === asked);
    return input && (input.line === undefined ? { queued: true } : { ran: true, turn: true });
  }

  private queueChanged(live: Live): void {
    this.syncQueue(live);
    this.emitController(live, live.turn?.turnId, queueFrame(live));
  }

  /** Shows what another engine on the conversation did with the messages waiting in it, if it did anything. */
  private refreshQueue(live: Live): void {
    if (this.syncQueue(live)) this.emitController(live, live.turn?.turnId, queueFrame(live));
  }

  /**
   * Brings the messages waiting here and those in the saved conversation together, and returns whether the ones here
   * changed. Never throws, as Session.save doesn't: a throw while a conversation closes would end the engine, others
   * and all.
   */
  private syncQueue(live: Live): boolean {
    const { queue: listed, session } = live;
    const here = [...beingWritten(live), ...listed];
    let queue = here;
    try {
      if (session.savedUid === undefined) {
        queue = this.awaitSave(live, here);
        this.keepUnsaid(live, queue);
      }
      const uid = session.savedUid;
      store.noteOpen(this.engine, live.closing ? undefined : uid);
      if (uid !== undefined && uid === live.queueSaved.uid) queue = this.shareQueue(live, queue, uid);
      else if (uid !== undefined) queue = this.moveQueue(live, queue, uid);
    } catch {
      // The database is busy, full or read-only. The queue goes on without it, until the next change or the close.
      return false;
    }
    letGoOf(live, new Set(queue));
    live.queue = queue.filter((input) => !beingWritten(live).includes(input));
    return live.queue.length !== listed.length || live.queue.some((input, i) => input !== listed[i]);
  }

  /**
   * A conversation that nothing was said in gets a row as soon as a message waits in it, as quail may be killed at any
   * moment. Not while another conversation keeps what waits here (awaitSave).
   */
  private keepUnsaid(live: Live, [waiting]: Input[]): void {
    if (waiting && live.queueSaved.uid === undefined) live.session.keepUnsaid(queueLabel(waiting));
  }

  /**
   * The row of a conversation that nothing was said in goes with the last message that waited in it: not while that one
   * is being sent, and not while another window may go on in it.
   */
  private dropUnsaid(live: Live): void {
    const { session } = live;
    if (session.savedUid === undefined || !session.unsaid || held(live)) return;
    this.refreshQueue(live); // another window may have left one in it
    if (live.queue.length || this.openInAnother(live)) return;
    session.keepUnsaid(undefined);
    this.syncQueue(live);
  }

  /** The conversation is still the one that keeps the queue, for this engine and any other that has it open. */
  private shareQueue(live: Live, here: Input[], uid: string): Input[] {
    let queue = here;
    const found = store.changeQueue(uid, (kept) => {
      queue = sharedQueue(here, keptQueue(kept), live.queueSaved.ids);
      return queueToSave(queue);
    });
    if (found) live.queueSaved = { uid, ids: savedIds(queue) };
    return queue;
  }

  /**
   * The conversation has no saved row, since /clear or because nothing was said yet. What it took along from another
   * one waits here, and stays saved there until this one is saved too: the engine may be killed at any moment. Another
   * engine that has that one open keeps it, and sends what it queued there itself. When that one's row is gone (every
   * message was deleted), each lists what waited until one sends or saves it (store.claimMessage).
   */
  private awaitSave(live: Live, here: Input[]): Input[] {
    const { queueSaved: saved } = live;
    if (saved.uid === undefined) return here;
    const others = store.openElsewhere(saved.uid, this.engine);
    let queue = here;
    const found = store.changeQueue(saved.uid, (kept) => {
      const there = keptQueue(kept);
      queue = stillWaiting(here, others ? [] : there, saved.ids);
      return queueToSave(stillWaiting(there, here, saved.ids));
    });
    // Gone too with nothing here that waited in it: what waits from now on is this conversation's own (keepUnsaid).
    const isOver = !found && !here.some(({ id }) => id && saved.ids.has(id));
    if ((others && found) || isOver) live.queueSaved = { uid: undefined, ids: new Set() };
    return queue;
  }

  /**
   * The conversation is saved as another one now, `uid`: a second copy, or the new one after /clear. What still waits
   * here goes along, except what came from another engine that still has the first one open: that may be about to send
   * it.
   */
  private moveQueue(live: Live, here: Input[], uid: string): Input[] {
    const { queueSaved: from } = live;
    let along = here;
    let queue = here;
    store.inTransaction(() => {
      const first = from.uid;
      if (first !== undefined) {
        const others = store.openElsewhere(first, this.engine);
        const found = store.changeQueue(first, (kept) => {
          const there = keptQueue(kept);
          along = stillWaiting(here, there, from.ids).filter((input) => !(others && input.kept));
          const taken = savedIds(along);
          return queueToSave(stillWaiting(there, here, from.ids).filter(({ id }) => !(id && taken.has(id))));
        });
        along = along.filter(({ id }) => !id || !from.ids.has(id) || store.claimMessage(first, id) || found);
      }
      // One that comes back to a conversation it had left waits there again.
      for (const { id } of along) if (id) store.unclaimMessage(uid, id);
      store.changeQueue(uid, (kept) => {
        queue = sharedQueue(along, keptQueue(kept), new Set());
        return queueToSave(queue);
      });
    });
    live.queueSaved = { uid, ids: savedIds(queue) };
    return queue;
  }

  /** Takes a message out of the queue to hand it back; undefined when another engine took it (claim). */
  private take(live: Live, index: number): Input | undefined {
    const [input] = live.queue.splice(index, 1);
    return this.claim(live, input) ? input : undefined;
  }

  /** Takes a message out of the queue to send it; undefined when another engine took it (claim). */
  private takeToSend(live: Live, index: number): Input | undefined {
    return this.claimToSend(live, live.queue.splice(index, 1)[0]);
  }

  /**
   * claim for a message that a turn starts with now, as that turn takes it. The saved conversation notes that it is
   * being sent until it holds it: should this engine be killed before that, the message waits there again.
   */
  private claimToSend(live: Live, { writing: _done, heldWith: _held, ...input }: Input): Input | undefined {
    let waited: store.Waited | undefined;
    const ours = this.claim(live, input, (message) => {
      store.noteSending(message, inputToSave(input));
      waited = message;
    });
    return ours ? { ...input, ...optional({ waited }) } : undefined;
  }

  /**
   * Takes a message out of the saved conversation: only the one who does may send it or hand it back. False when another
   * engine on the same conversation took it first: a moment after both listed it, or since the conversation is gone.
   * `note` is for one that was there, and is saved together with its leaving.
   */
  private claim(live: Live, { id }: Input, note = (_message: store.Waited) => {}): boolean {
    const { uid, ids } = live.queueSaved;
    if (!uid || !id || !ids.has(id)) return true;
    let there = true;
    try {
      const found = store.changeQueue(
        uid,
        (kept) => {
          const waiting = keptQueue(kept);
          const rest = waiting.filter((other) => other.id !== id);
          there = rest.length < waiting.length;
          return queueToSave(rest);
        },
        () => {
          if (!there) return;
          // Noted while the row is there too: it may be gone before the other engine looks again.
          store.claimMessage(uid, id);
          note({ uid, id });
        },
      );
      if (!found) there = store.claimMessage(uid, id);
      // Neither side has it now. Should it wait there again (waitsAgain, neverSent), it is new here, not one that was dropped.
      live.queueSaved = { uid, ids: new Set([...ids].filter((known) => known !== id)) };
    } catch {
      // As in syncQueue: the queue goes on without the database.
    }
    return there;
  }

  /**
   * Stop kept the message of a turn from its hooks: it waits again, in front, and whether it does. One that had waited
   * goes back to where it is noted as being sent (claimToSend), under its own name, so that it is in one place whenever
   * quail is killed. When that place is gone, another engine that lists it still may have taken it.
   */
  private waitsAgain(live: Live, { waited, steers: _over, ...input }: Input): boolean {
    try {
      if (waited && store.waitAgain(waited)) {
        const { uid, ids } = live.queueSaved;
        // Since /clear: it is listed here, and the earlier conversation keeps it until this one is saved (awaitSave).
        if (live.session.savedUid === undefined && uid === waited.uid) {
          live.queue.unshift({ ...input, id: waited.id });
          live.queueSaved = { uid, ids: new Set([...ids, waited.id]) };
        }
        this.syncQueue(live);
        const back = live.queue.findIndex(({ id }) => id === waited.id);
        if (back < 0) return false;
        live.queue[back] = { ...live.queue[back], heldWith: undefined }; // the stop holds it with the rest (holdQueue)
        return true;
      }
      if (waited && !store.claimMessage(waited.uid, waited.id)) return false;
    } catch {
      return false; // The database is busy: the note stays, and the message waits again once quail has ended.
    }
    live.queue.unshift(joining(input));
    return true;
  }

  /**
   * The turn ended without the conversation holding its message, which was refused. It doesn't wait again, as a notice
   * said why; when quail closes nobody has read that, and it does.
   */
  private neverSent(live: Live, message: store.Waited): void {
    try {
      if (live.closing) store.waitAgain(message);
      else store.endSending(message);
    } catch {
      // As in syncQueue: the queue goes on without the database. The message waits again once quail has ended.
    }
  }

  /**
   * Whether a command that was being written when the conversation closed waits in it, or another engine took it from
   * there: its sender is not given the line back then. A conversation that is gone or was never saved keeps nothing.
   */
  private keptAtClose({ queueSaved: { uid, ids } }: Live, { id }: Input): boolean {
    if (!uid || !id || !ids.has(id)) return false;
    try {
      const found = store.changeQueue(uid, (kept) => kept);
      return found || !store.claimMessage(uid, id);
    } catch {
      return false;
    }
  }

  /**
   * Run a slash command typed in a client. Built-ins run against a CommandHost made of protocol frames; a custom
   * command, a skill or an MCP prompt becomes a turn, as in the terminal. The reply comes when the command is done, so
   * a command that asks (prompt.requested) replies after the owner answers. Images go with the turn; a built-in takes
   * none.
   */
  private async invoke(
    live: Live,
    { line, images }: Pick<Input, 'images'> & { line: string },
    sender: Sender,
    requestId: string,
  ): Promise<Served> {
    const { cmd, args } = parseSlash(line);
    if (OPENED_BY_CLIENT.has(cmd))
      return failure('unavailable', 'Open an earlier conversation from the Sessions page.');
    if (cmd === '/say') return failure('unavailable', this.hubServed ? SAY_ON_AN_OLD_PAGE : SAY_NOT_HERE);
    // A command that is no built-in takes its place at once: a message read with it from the socket would go first.
    let refused: Served | undefined;
    const refuse = (why: string) => {
      refused = failure('invalid', why);
    };
    // The rule of config.set, with its code: a page that hears `needsPasskey` has the owner confirm and asks again.
    const surface = () => this.surfaceOf?.(requestId) ?? 'web';
    const client = { operator: sender.mentionRoots === undefined, surface };
    const maySave: CommandHost['maySave'] = (key, value) => {
      const refusal = settingRefusal(client, key, value);
      if (refusal) refused = refusal;
      return !refusal;
    };
    const outcome = findBuiltin(cmd)
      ? await this.withCommandHost(live, sender, requestId, (host) =>
          runCommand({ ...host, refuse, maySave, images }, line),
        )
      : 'unknown';
    if (refused !== undefined) return refused;
    if (outcome === 'ran') return ok<'command.invoke'>({ ran: true });
    if (outcome === 'busy') return busy(mustWait(live, cmd));
    const command = { line, images, asked: this.clientsId(requestId), ...sentAtThisMac(sender) };
    const cwd = live.session.cwd;
    const custom = loadCommands(cwd).find((c) => c.name === cmd.toLowerCase());
    const skill = custom
      ? undefined
      : slashSkills(loadSkills(cwd), loadCommands(cwd)).find((k) => skillSlashName(k) === cmd.toLowerCase());
    if (skill) return this.startCommand(live, { text: skillMessage(skill, args), ...command });
    const sent = { ...command, requestId };
    if (!custom) return this.invokePrompt(live, sent);
    return this.write(live, sent, (signal) => expandCommand(custom, args, cwd, signal));
  }

  /**
   * Run an MCP prompt command (`/<server>:<prompt>`): the fetched prompt becomes a turn. A usage error or the server's
   * own error is the reply, and no turn starts.
   */
  private async invokePrompt(live: Live, sent: SentCommand): Promise<Served> {
    const { cmd, args } = parseSlash(sent.line);
    const prompt = promptCommandNamed(cmd, mcpPromptCommands());
    if (prompt) return this.write(live, sent, (signal) => expandPromptCommand(prompt, args, signal));
    return failure('invalid', this.unknownCommand(live, cmd));
  }

  /** A project skill waiting for /trust is named, not unknown: /help may have listed it before it was edited. */
  private unknownCommand(live: Live, cmd: string): string {
    const cwd = live.session.cwd;
    return waitingSkillNotice(cmd, scanSkills(cwd).waiting, cwd) ?? `Unknown command ${cmd}. Type /help for the list.`;
  }

  /** What writes the message of a command that takes a moment; undefined when there is no such command any more. */
  private writerOf(live: Live, line: string): Writer | undefined {
    const { cmd, args } = parseSlash(line);
    const cwd = live.session.cwd;
    const custom = loadCommands(cwd).find((c) => c.name === cmd.toLowerCase());
    if (custom) return (signal) => expandCommand(custom, args, cwd, signal);
    const prompt = promptCommandNamed(cmd, mcpPromptCommands());
    return prompt && ((signal) => expandPromptCommand(prompt, args, signal));
  }

  /**
   * Writes the message of a command that takes a moment, and runs it in the place the command was sent: what is sent
   * meanwhile waits behind it. With nothing running the command holds the conversation, so quail is working and Stop
   * ends it; else its line waits in the queue, and holds the conversation once its turn comes (runQueued). A command
   * that is stopped gives its place up, and its sender gets the line back with why; so does one that fails. When the
   * sender has left, the client that stops it gets the line (interrupt), and one that fails goes on waiting.
   *
   * It is saved with the messages that wait from the start, so it isn't lost when the engine stops. One place has it at
   * a time: only the engine that takes it out of there (claim) runs it or gives it back to its sender, who is told that
   * it waits when it is still there.
   */
  private async write(live: Live, sent: SentCommand, work: Writer): Promise<Served> {
    const { line, images, asked, atThisMac } = sent;
    const { cmd } = parseSlash(line);
    const writing = new AbortController();
    live.writing.set(writing, sent);
    const input = joining({ text: '', line, images, asked, writing, ...optional({ atThisMac }) });
    if (held(live)) {
      live.queue.push(input);
      this.queueChanged(live);
    } else {
      this.prepare(live, writing, 'preparing', input);
      this.refreshQueue(live);
    }
    const written = await writtenBy(work, writing.signal);
    live.writing.delete(writing);
    const elsewhere = ok<'command.invoke'>({ ran: true, turn: true });
    if (live.closing) {
      this.release(live, writing);
      await live.retired;
      return this.keptAtClose(live, input) ? elsewhere : failure('cancelled', closedBefore(cmd));
    }
    const holds = live.working.has(writing);
    const next = live.working.get(writing)?.input;
    this.release(live, writing);
    const at = live.queue.findIndex((queued) => queued.writing === writing);
    const message = written && 'text' in written ? written : undefined;
    if (at >= 0 && message) {
      this.sayOf(live, message);
      const { writing: _done, ...waiting } = live.queue[at];
      live.queue[at] = asWritten(waiting, message);
      this.refreshQueue(live);
      return elsewhere;
    }
    const waiting = at >= 0 ? live.queue[at] : next;
    if (waiting && written && 'error' in written && this.leftBehind(sent.requestId) !== undefined) {
      // No page has its line any more, so it goes on waiting in its place.
      const { writing: _ended, ...again } = waiting;
      if (at >= 0) live.queue.splice(at, 1, ...heldBack([again]));
      else live.queue.unshift(...heldBack([again]));
      this.queueChanged(live);
      if (live.queue.some(({ id }) => id === again.id)) this.sayStillWaits(live, line, written.error);
      if (holds) this.freed(live, false);
      return elsewhere;
    }
    if (at >= 0) {
      const ours = this.take(live, at);
      this.queueChanged(live);
      return ours ? notWritten(cmd, written) : elsewhere;
    }
    // Taken back out of the queue, here or by another engine, which ended the writing.
    if (!holds) return elsewhere;
    const goes = next && message && this.claimToSend(live, asWritten(next, message));
    if (goes) {
      this.sayOf(live, message);
      return this.startCommand(live, { ...goes, line });
    }
    const ours = next !== undefined && !message && !sent.takenElsewhere && this.claim(live, next);
    // Ended by Stop, not by another engine that took it (letGoOf): what waits behind it is the owner's to send, whoever
    // has the command.
    this.freed(live, next !== undefined && writing.signal.aborted);
    return ours ? notWritten(cmd, written) : elsewhere;
  }

  /** What there is to tell the owner of a message a command wrote. */
  private sayOf(live: Live, { notice }: { notice?: string }): void {
    if (notice) this.emitEvent(live, undefined, { type: 'notice', text: notice });
  }

  /**
   * A command holds the conversation until `release`: a client shows quail working, and Stop aborts `stop`. `input` is
   * the command whose message is being written meanwhile.
   */
  private hold(live: Live, stop: AbortController, phase: WorkingPhase, input?: Input): void {
    let end = () => {};
    const ended = new Promise<void>((resolve) => {
      end = resolve;
    });
    live.working.set(stop, { phase, ended, end, ...(input ? { input } : {}) });
    // A page knows a turn is running from turn.started and turn.ended; a command says so in the status frame.
    if (phase === 'compacting' || phase === 'rewinding' || phase === 'drawing' || phase === 'asking')
      this.statusChanged(live, { busy: true });
  }

  /**
   * Holds the conversation for a command that gets a message ready (`input`, when it waits as one), and says so to the clients unless that is done
   * already: most commands only fill in a text, and their turn starts at once.
   */
  private prepare(live: Live, writing: AbortController, phase: 'preparing' | 'resending', input?: Input): void {
    this.hold(live, writing, phase, input);
    setImmediate(() => {
      if (live.working.has(writing) && !live.closing) this.statusChanged(live, { busy: true });
    });
  }

  private release(live: Live, stop: AbortController): void {
    const command = live.working.get(stop);
    live.working.delete(stop);
    command?.end();
  }

  /**
   * A command holds the conversation no longer. What it does `next` (a retry sends its message) goes first; then what
   * waits runs, or after Stop waits for the owner.
   */
  private freed(live: Live, stopped: boolean, next = () => {}): void {
    this.statusChanged(live, { busy: held(live) });
    next();
    if (stopped) this.holdQueue(live);
    else this.runQueued(live);
    this.dropUnsaid(live);
  }

  /** Runs what a command of the owner's wrote as a turn shown as the typed line, or queues it, and says which. */
  private startCommand(live: Live, input: Input & { line: string }): Served {
    if (live.closing) {
      const [cmd] = input.line.split(/\s/, 1);
      return failure('unavailable', `The conversation was closed before ${cmd} started, so nothing was sent.`);
    }
    const turnId = this.startTurn(live, input);
    return ok<'command.invoke'>({ ran: true, turn: true, ...optional({ turnId }) });
  }

  /** Settle a waiting prompt with the owner's choice. Only an offered value is accepted; null cancels. */
  private answerPrompt(live: Live, promptId: string, value: string | null): Served {
    const prompt = live.prompts.get(promptId);
    if (!prompt) return failure('stale', 'That question was already answered or withdrawn.');
    if (value !== null && !prompt.offered.has(value)) return failure('invalid', 'That answer was not offered.');
    live.prompts.delete(promptId);
    prompt.resolve(value ?? undefined);
    this.emitController(live, undefined, { kind: 'prompt.closed', promptId });
    return ok<'prompt.answer'>({ accepted: true });
  }

  private ask(
    live: Live,
    p: { type: 'pick' | 'confirm'; title: string; body?: string; patch?: string; items: PickItem[] },
  ): Promise<string | undefined> {
    // Never numbered: an answer given offline can arrive after a restart, and must not settle another question.
    const promptId = randomUUID();
    return new Promise((resolve) => {
      const requested = {
        kind: 'prompt.requested' as const,
        promptId,
        type: p.type,
        title: p.title,
        ...optional({ body: p.body, patch: p.patch }),
        items: p.items.map((i) => ({ label: i.label, value: i.value, ...optional({ hint: i.hint }) })),
      };
      live.prompts.set(promptId, { offered: new Set(p.items.map((i) => i.value)), resolve, requested });
      this.emitController(live, undefined, requested);
    });
  }

  /** Withdraw every waiting prompt (the conversation is closing): each resolves as cancelled. */
  private withdrawPrompts(live: Live): void {
    for (const [promptId, prompt] of live.prompts) {
      prompt.resolve(undefined);
      this.emitController(live, undefined, { kind: 'prompt.closed', promptId });
    }
    live.prompts.clear();
  }

  /** A client's clipboard took what a command copied: every client reads so, as the terminal's owner does. */
  private copied(live: Live, copyId: string): Served {
    const text = live.copies.get(copyId);
    if (text === undefined) return ok<'copy.done'>({ accepted: false });
    live.copies.delete(copyId);
    this.emitEvent(live, live.turn?.turnId, { type: 'notice', text, tone: 'ok' });
    return ok<'copy.done'>({ accepted: true });
  }

  /**
   * Runs a command with the front end it sees in a client. A message that it gets ready to be sent again (/retry, /edit)
   * holds the conversation from then until it is sent or the command ends without: the model's server and hooks may keep
   * it waiting, and then the command still has files to put back and the conversation to cut. What is sent meanwhile
   * waits, nothing closes the conversation, and Stop gives the message up (CommandHost.prepare).
   */
  private async withCommandHost<T>(
    live: Live,
    sender: Sender,
    requestId: string,
    run: (host: CommandHost) => Promise<T>,
  ): Promise<T> {
    const stop = new AbortController();
    const host = this.clientHost(live, sender, requestId, stop);
    const prepare: ClientHost['prepare'] = async (text, o) => {
      if (live.closing) stop.abort();
      this.prepare(live, stop, 'resending');
      const ready = await unlessStopped(stop.signal, () => host.prepare(text, o));
      return ready ?? { refused: STOPPED_BEFORE_SENT };
    };
    try {
      // A command that was waiting (for git, a list) when the conversation closed must not go on and change anything.
      return await run({ ...host, prepare, busy: () => live.closing || held(live, stop) });
    } finally {
      this.contextChanged(live);
      if (live.working.has(stop)) {
        this.release(live, stop);
        this.freed(live, stop.signal.aborted);
      }
    }
  }

  /** What a client's commands do: everything goes out as frames to whoever is watching. `stop` ends their message. */
  private clientHost(live: Live, sender: Sender, requestId: string, stop: AbortController): ClientHost {
    const effect = (e: Omit<Extract<Controller, { kind: 'client.effect' }>, 'kind'>) =>
      this.sendEvent(live, { controller: { kind: 'client.effect', ...e } }, live.turn?.turnId, undefined, requestId);
    const say = (markdown: string) =>
      this.emitController(live, live.turn?.turnId, { kind: 'command.output', markdown });
    const showDrawing = (drawing: string) =>
      this.emitController(live, live.turn?.turnId, { kind: 'command.output', markdown: DRAWING, drawing });
    // The command's own tone, as the terminal draws it; the protocol's warning is a notice without one.
    const notice = (text: string, tone: Tone = 'info') =>
      this.emitEvent(live, live.turn?.turnId, { type: 'notice', text, ...(tone === 'warn' ? {} : { tone }) });
    return {
      atThisMachine: sender.mentionRoots === undefined, // as Sender says of itself
      session: () => live.session,
      busy: () => live.closing || held(live),
      closing: () => live.closing,
      offeredModels: (wanted) => this.offeredModels(this.config, wanted),
      commands: () => [
        ...commandsFor(sender.mentionRoots === undefined)
          .filter((d) => !OPENED_BY_CLIENT.has(d.name))
          .map((d) => [d.name, d.name === '/say' ? SAY_HELP : d.help] as [string, string]),
        ...ownHelp(live.session.cwd),
      ],
      shortcuts: PAGE_SHORTCUTS,
      say,
      notice,
      pick: (p) => this.ask(live, { type: 'pick', ...p }),
      confirm: (p) =>
        this.ask(live, { type: 'confirm', title: p.title, body: p.body, patch: p.patch, items: p.choices }),
      open: (surface, arg) => {
        const { keyAdvice } = this;
        if (surface === 'connect' && arg && keyAdvice)
          this.emitEvent(live, live.turn?.turnId, { type: 'notice', text: keyAdvice(arg) });
        else effect({ effect: 'open', surface, ...optional({ arg }) });
      },
      // Only the hub's pages have the popover (they ask for session.context as it opens); the stdio helper's app
      // doesn't know the surface, so there the command prints its report.
      ...(this.hubServed ? { showContext: () => effect({ effect: 'open', surface: 'context' }) } : {}),
      // The dialog of the model's values, which reads tune.get as it opens; the stdio helper serves no such method.
      ...(this.hubServed ? { showTune: () => effect({ effect: 'open', surface: 'tune' }) } : {}),
      // The Assistant page, where a yes is given. A page that has none says to use the terminal (web/src/surface.ts). The
      // stdio helper's app is never asked to open it, so there /assistant itself says where to go.
      ...(this.hubServed ? { showAssistant: () => effect({ effect: 'open', surface: 'assistant' }) } : {}),
      // A page draws the picture as it comes, and every picture is on the app's Pictures page. The stdio helper serves
      // neither, so there /image waits and says where the file is.
      ...(this.hubServed ? { showDrawing } : {}),
      // The Changes pane, which the pages have for a conversation in a project (Code and Work); a chat has none.
      ...(this.hubServed && (live.session.mode === 'code' || live.session.mode === 'work')
        ? { showChanges: () => effect({ effect: 'open', surface: 'changes' }) }
        : {}),
      replaceSession: (next) => {
        const told = settingsProblems(live.session);
        if (next.browser !== live.session.browser) void live.session.browser?.forget();
        live.session = next;
        // /resume and the like bring a new Viewer3d, whose restore may already have reported its scene to nobody.
        this.viewer?.follow(next.viewer3d);
        this.mockups?.follow(next.mockups);
        this.statusChanged(live);
        this.tellSettingsProblems(live, told);
        this.toolsReplaced?.();
      },
      openBeside: async (copy, said) => {
        const refused = this.openCopy ? await this.openCopy(copy, said) : 'Open it from the Conversations page.';
        const named = copy.title ? ` as “${copy.title}”` : '';
        if (refused !== undefined) return `The copy is saved${named}, but it couldn’t be opened. ${refused}`;
        effect({ effect: 'open', surface: 'conversation', arg: copy.id });
        return undefined;
      },
      clearConversation: () => this.clearConversation(live),
      resetTranscript: async (how = 'replay') => {
        if (how === 'replay') {
          this.redraw(live);
          this.refreshQueue(live);
          return;
        }
        this.emitController(live, undefined, { kind: 'transcript.reset' });
        this.tellSettingsProblems(live);
      },
      refresh: () => this.statusChanged(live),
      submit: async (text, o) => void this.startTurn(live, { text, images: o?.images, ...sentAtThisMac(sender) }),
      prepare: async (text, o) => {
        // What can refuse a message here: the message itself (readyMessage), and the UserPromptSubmit hooks.
        const draft = { text, images: o?.images, ...(o?.own ? { own: { unread: o.unread } } : {}) };
        if (o?.pins?.model) await live.session.learnWhereModelsRun(stop.signal);
        const ready = await readyMessage(readyOn(live.session, o?.pins), draft, messageSender(sender));
        if ('refused' in ready) return ready;
        if (stop.signal.aborted) return { refused: STOPPED_BEFORE_SENT };
        const hooked = await live.session.promptHook(ready.text, stop.signal);
        if (hooked.outcome?.block) return { refused: blockedByHook(hooked.outcome.block) };
        const { images, ownWords, notAttached } = ready;
        const { unread, typedLine, label, pins, imagesGone, steers } = o ?? {};
        const sent = { ...optional({ unread, typedLine, label, pins, imagesGone, steers }), notAttached };
        const input = { text, attached: ready.text, images, hooked, ownWords, ...sent, ...sentAtThisMac(sender) };
        const send = () => {
          this.release(live, stop);
          this.startTurn(live, input, { stopped: stop.signal });
        };
        return { send, stop: stop.signal };
      },
      // The switch's own request, so a typed /auto is refused and warns as the switch does.
      setAuto: (on) => {
        const served = this.setAuto(live, on);
        if (served.ok) served.after?.();
        else notice(served.error.message, 'warn');
      },
      setPlanMode: (on) => {
        const refusal = this.modeRefusal(live, 'plan mode');
        if (refusal) return notice(refusal, 'warn');
        live.session.planMode = on;
        // Plan mode asks before it acts, so auto going on with it would contradict the switch the page shows.
        if (on) live.session.auto = false;
        this.modeChanged(live);
      },
      // Only the client knows whether its clipboard took the text: `done` waits for its copy.done.
      copy: (text, done) => {
        const copyId = randomUUID();
        live.copies.set(copyId, done);
        effect({ effect: 'copy', text, copyId });
      },
      save: (name, text, mime) => {
        const refusal = tooLargeToSend({ name, text, ...optional({ mime }) });
        if (refusal) return notice(refusal, 'error');
        effect({ effect: 'save', name, text, ...optional({ mime }) });
      },
      diff: (patch) => say(`\`\`\`diff\n${patch}\n\`\`\``),
      working: async (phase, run, next) => {
        const stop = new AbortController();
        this.hold(live, stop, phase);
        let after = () => {};
        try {
          const result = await run(stop.signal);
          after = () => next?.(result);
          return result;
        } finally {
          this.release(live, stop);
          this.freed(live, stop.signal.aborted, after);
        }
      },
      leave: async () => effect({ effect: 'open', surface: 'home' }),
    };
  }

  /**
   * /clear in a client: the conversation is emptied but keeps its session id, because every client holds it by that id
   * and every later request names it (the terminal's new id would leave them all with "no open conversation"). So the
   * saved old conversation moves to a fresh id first, where the sessions list still shows it, and the live id has no
   * saved row until its first turn. A capture still waiting for the old conversation goes with it (reassignCapture).
   * Every client then gets the blank status: an empty title and the empty context, which the transcript.reset frame
   * that follows does not carry. The hub holds nothing else by id, so it needs no word.
   */
  private clearConversation(live: Live): void {
    const { session } = live;
    const archivedId = randomUUID();
    // If this throws, the saved conversation stays where it is and so does the live one: clearing anyway would let
    // the next save overwrite it (cmdClear says so, and clears nothing).
    store.archiveSession(session.id, archivedId);
    reassignCapture(session.id, archivedId);
    session.clear({ archiveAs: archivedId });
    this.refreshQueue(live);
    this.statusChanged(live, { title: '' });
  }

  /**
   * Send the status line to every client; `busy` only when a command that holds the conversation starts or ends, and
   * `title` for a conversation that has none of its own yet (see statusFrame).
   */
  private statusChanged(live: Live, o: { busy?: boolean; title?: string } = {}): void {
    live.told = toldStatus(live.session);
    this.emitController(live, live.turn?.turnId, statusFrame(live, o));
  }

  /**
   * Tell the clients how full the context is now, when that differs from what they were last told (a status frame
   * a command sent itself, as /model does, already told them).
   *
   * Every path that changes the conversation, its model or its window must end here. A client draws its meter from
   * these frames and the open, snapshot and attach replies alone, so a change that skips this leaves the meter on
   * the old count until something else sends a status frame. Today those paths are a turn (after each of
   * `MAY_CHANGE_CONTEXT` and at its end), a slash command (`invoke`: /compact, /clear, /rewind, /retry) and
   * `session.revise` (retry, edit, delete). A new request that cuts or rewrites messages outside a turn calls this
   * before it replies.
   */
  private contextChanged(live: Live): void {
    if (!sameStatus(toldStatus(live.session), live.told)) this.statusChanged(live);
  }

  /**
   * Retry, edit or delete at a message the owner typed, for a client's buttons: the same operation the slash
   * commands run (src/interaction/revise.ts), so the cut, the notice and the reset every client gets are theirs
   * too. Nothing asks here: a client that deletes asks its owner first. A refusal is the reply, with the sentence.
   */
  private async revise(
    live: Live,
    params: Extract<RequestFrame, { method: 'session.revise' }>['params'],
    sender: Sender,
    requestId: string,
  ): Promise<Served> {
    const ask = { action: params.action, ...optional({ turn: params.turn, text: params.text }) };
    const outcome = await this.withCommandHost(live, sender, requestId, (host) => reviseConversation(host, ask));
    if (outcome.ok) return ok<'session.revise'>({ action: outcome.action, turn: outcome.turn, later: outcome.later });
    // The engine's sentence names the terminal's key; a page has a Stop button.
    if (outcome.reason === 'busy')
      return busy(
        filesGoingBack(live)
          ? 'quail is putting the files back. Wait for it to finish, then try again.'
          : 'quail is still working. Stop it, then try again.',
      );
    return failure(REFUSAL_CODES[outcome.reason], outcome.message);
  }

  /**
   * Says what a mistake in a settings file keeps from applying, apart from what clients were `told` already. A client
   * shows no other sign of it, so this follows every start of a transcript: the open, and each reset, which takes the
   * earlier notices away.
   */
  private tellSettingsProblems(live: Live, told: string[] = []): void {
    const problems = settingsProblems(live.session);
    for (const text of problems) if (!told.includes(text)) this.emitEvent(live, undefined, { type: 'notice', text });
    live.session.settingsTold(problems);
  }

  /** Send the saved conversation as event frames to every client, as an open with resume does. */
  private replayInto(live: Live): void {
    const { session } = live;
    const { messages, numbering } = session.conversation.view;
    for (const item of replayedForClients(messages, session.tools, numbering.turns)) this.sendReplayed(live, item);
  }

  /**
   * One line of the saved conversation as an event frame. It says the time its message was saved with, or none:
   * a replayed line happened earlier, so it is never stamped with now.
   */
  private sendReplayed(live: Live, item: ReplayBody): void {
    // replayFrames only emits turn lines, which read the same under the protocol's Controller type; its approval
    // lines are never in a replay, so the wider ControllerLine choices type never reaches the app.
    const body = item.body as { event: AgentEvent } | { controller: Controller };
    this.sendEvent(live, body, item.turnId, { at: item.at });
  }

  /** The conversation this host serves, for the hub; undefined before session.open. */
  info(): HostInfo | undefined {
    const live = this.live;
    if (!live) return;
    const { session } = live;
    return {
      sessionId: session.id,
      mode: session.mode,
      model: session.model,
      title: session.title,
      cwd: session.cwd,
      busy: held(live),
      waiting: live.approvals.size > 0 || live.prompts.size > 0,
    };
  }

  /**
   * Which saved conversation this is, for the mark that a reply was not seen: the id its row is under, which is another
   * than the one it is open under once it went on as a second copy, and its uid (Session.savedId, savedUid).
   */
  saved(): { id?: string; uid?: string } {
    const session = this.live?.session;
    return { id: session?.savedId, uid: session?.savedUid };
  }

  /** The conversation's tools, for the hub to tell which MCP servers are still needed; none before session.open. */
  tools(): ToolDef[] {
    return this.live?.session.tools ?? [];
  }

  /** Gives the open conversation a setting that was just changed in the config (see applySetting). */
  applySetting(key: string): string | undefined {
    return this.live && applySetting(this.live.session, key);
  }

  /** The bytes of an image sent with one of this conversation's messages, by its id; undefined when none has it. */
  sentImage(id: string): Buffer | undefined {
    const { live } = this;
    if (!live) return undefined;
    // The owner's messages alone: a tool's picture for the model (a screenshot) is not shown on the page.
    const theirs = live.session.conversation.view.messages.flatMap((m) => (m.role === 'user' ? [m.images] : []));
    for (const images of [...theirs, live.turn?.images]) {
      const at = images ? imageIds(images).indexOf(id) : -1;
      if (images && at >= 0) return Buffer.from(images[at] as string, 'base64');
    }
    return undefined;
  }

  /** The seq of the newest event frame sent. */
  currentSeq(): number {
    return this.live?.seq ?? 0;
  }

  /** What session.snapshot replies, for the hub's session.attach. */
  snapshotResult(): SessionSnapshot | undefined {
    return this.live && this.snapshotOf(this.live);
  }

  /**
   * The saved conversation as event frames numbered to end at the current seq, for a client that missed more than
   * the hub keeps. Numbering them below the live stream means the frames that follow still apply in order. When the
   * replay is longer than the stream so far (it never is in practice: streamed text alone outnumbers it), its oldest
   * lines are left out.
   */
  replayForReset(): EventFrame[] {
    const live = this.live;
    if (!live) return [];
    const { session } = live;
    // The replay ends with the last turn's turn.ended, which a turn still streaming has not had: a running turn or a
    // command holding the conversation says so after it, or the page would show it idle (no Stop) and offer Edit and
    // Retry on a turn that is still going. Messages waiting in the queue are shown again for the same reason.
    const busy = live.turn !== undefined || live.working.size > 0;
    const holding = [
      // It names the running turn, as the frames that said so are not in the replay: a Stop there is for that turn.
      ...(busy
        ? [
            {
              ...(live.turn ? { turnId: live.turn.turnId } : {}),
              body: { controller: statusFrame(live, { busy }) },
            },
          ]
        : []),
      ...(live.queue.length ? [{ body: { controller: queueFrame(live) } }] : []),
    ];
    // The call that is running and the decisions still waiting come last: a page that starts over from this replay has
    // nothing else to draw them from, and the turn would wait on the owner for ever. Answered decisions are gone from
    // both maps.
    const waiting = [
      ...(live.turn?.call ? [{ turnId: live.turn.turnId, body: { event: live.turn.call } }] : []),
      ...(live.turn?.reading ? [{ turnId: live.turn.turnId, body: { event: live.turn.reading } }] : []),
      ...[...live.approvals.values()].map((a) => ({ turnId: a.turnId, body: { controller: a.requested } })),
      ...[...live.prompts.values()].map((p) => ({ body: { controller: p.requested } })),
    ];
    const { messages, numbering } = session.conversation.view;
    const saved = live.turn ? withoutOpenCalls(messages) : messages;
    const replayed: Array<Omit<ReplayBody, 'body'> & { body: object }> = [
      ...replayedForClients(saved, session.tools, numbering.turns),
      ...settingsProblems(session).map((text) => ({ body: { event: { type: 'notice', text } } })),
      ...holding,
      ...waiting,
    ];
    const bodies = replayed.slice(-live.seq || undefined);
    const first = live.seq - bodies.length + 1;
    return bodies.map(
      (item, i) =>
        ({
          kind: 'event',
          sessionId: live.session.id,
          seq: first + i,
          ...(item.turnId === undefined ? {} : { turnId: item.turnId }),
          ...(item.at === undefined ? {} : { at: item.at }),
          ...(item.body as object),
        }) as EventFrame,
    );
  }

  /**
   * Tell every client news about the conversation (the hub's "reopened from its last save"), in the accent tone:
   * nothing went wrong, so it is not drawn as a warning.
   */
  notice(text: string): void {
    const live = this.live;
    if (live) this.emitEvent(live, undefined, { type: 'notice', text, tone: 'accent' });
  }

  /**
   * Stop the running turn and any command changing the conversation (/compact), as Esc does in the terminal. A Stop
   * that names a turn stops that one, or for a moment the one that carries its work on (STOP_CARRIES_MS), or nothing.
   * One for no turn (null) stops only the command.
   */
  private interrupt(live: Live, turnId?: string | null): Served {
    const turn = live.turn;
    // One pressed as a turn ended for a message still names that turn, and means the work, which this one carries on.
    const before = turn?.carriesOn && Date.now() < turn.carriesOn.until ? turn.carriesOn.turnId : undefined;
    const meant = turnId === undefined || (turn?.turnId ?? null) === turnId || (!!turnId && before === turnId);
    if (!meant) return ok<'turn.interrupt'>({ interrupted: false });
    if (!turn && !live.working.size) return ok<'turn.interrupt'>({ interrupted: false });
    const [stop, stopped] = [...live.writing].find(([writing]) => isPreparing(live, writing)) ?? [];
    const input = stop && live.working.get(stop)?.input;
    for (const stop of live.working.keys()) stop.abort();
    if (turn) {
      turn.controller.abort();
      this.broker.cancelAll(live.session.id);
    }
    const asked = stopped && this.leftBehind(stopped.requestId);
    // Handed back only by the engine that has it: another one may have sent it (claim).
    if (!input || !stopped || asked === undefined) return ok<'turn.interrupt'>({ interrupted: true });
    if (!this.claim(live, input)) {
      stopped.takenElsewhere = true;
      return ok<'turn.interrupt'>({ interrupted: true });
    }
    const { line, images } = stopped;
    const unsent = { text: line, ...optional({ images }), message: stoppedNotice(line), asked };
    return ok<'turn.interrupt'>({ interrupted: true, unsent });
  }

  /**
   * Why auto or plan mode can't change now, for a switch and a typed command alike; undefined when it can. While an
   * approval or a question waits, the terminal's card has the keys, so no command can be typed there, and its
   * shift+tab allows the waiting request as auto goes on. A client has the box and the switches beside the card, and
   * neither may answer a decision by itself, or change the mode the card was asked under. The refusal names what waits
   * as the page shows it (see waitingDecision).
   */
  private modeRefusal(live: Live, what: 'auto mode' | 'plan mode'): string | undefined {
    const waiting = this.broker.pending(live.session.id);
    if (!waiting.length) return undefined;
    return `${waitingDecision(live, waiting)} is waiting. Answer it, then change ${what}.`;
  }

  /** Tells every client which mode the conversation is in now, for their switches. */
  private modeChanged(live: Live): void {
    const { auto, planMode } = live.session;
    this.emitEvent(live, live.turn?.turnId, { type: 'mode', planMode, auto });
  }

  /**
   * Turns auto mode on or off, as shift+tab does in the terminal, and tells the app with a mode event. Refused while
   * a decision waits (modeRefusal). Where auto mode can't run commands unasked it gives the terminal's sandbox
   * warning, in the reply and as a notice in the conversation, where every client sees it.
   */
  private setAuto(live: Live, auto: boolean): Served {
    const { session } = live;
    const refusal = this.modeRefusal(live, 'auto mode');
    if (refusal) return busy(refusal);
    session.auto = auto;
    if (auto) session.planMode = false;
    const warning = autoModeWarning(session);
    return ok<'session.setAuto'>(
      { auto: session.auto, planMode: session.planMode, ...(warning ? { warning } : {}) },
      () => {
        this.modeChanged(live);
        if (warning) this.emitEvent(live, live.turn?.turnId, { type: 'notice', text: warning });
      },
    );
  }

  private decide(sessionId: string, params: { decisionId: string; answer: unknown }): Served {
    const result = this.broker.answer(sessionId, params.decisionId, params.answer);
    if (result.ok) return ok<'decision.answer'>({ accepted: true });
    return failure(result.code, result.message);
  }

  /**
   * Gives the open conversation a new title, as the owner's rename from a page, so its clients show it. False when
   * this host is not serving that conversation.
   */
  rename(sessionId: string, title: string): boolean {
    const live = this.liveFor(sessionId);
    if (!live) return false;
    // One that went on as a second copy is another conversation in the lists: the name is for the one named there.
    if (live.session.savedId !== sessionId) return false;
    live.session.rename(title);
    this.statusChanged(live);
    return true;
  }

  /**
   * Closes the conversation as session.close does, unless it is working: a turn, a command or a waiting approval
   * keeps it open. Returns whether it is closed (true also when this host serves nothing).
   */
  async closeIfIdle(): Promise<boolean> {
    const live = this.live;
    if (!live) return true;
    // No await before close() starts: the hub has already taken the conversation out of its table by then.
    if (!this.idle()) return false;
    await this.close(live);
    return true;
  }

  /** Whether nothing is working in the conversation: no turn, no command and no approval waiting. */
  idle(): boolean {
    const live = this.live;
    return !live || (!held(live) && this.broker.pending(live.session.id).length === 0);
  }

  private async close(live: Live): Promise<Served> {
    await this.retire(live);
    await flushCapture(live.session.id);
    this.emitController(live, undefined, { kind: 'session.closed', sessionId: live.session.id, outcome: 'closed' });
    this.forget(live);
    return ok<'session.close'>({ closed: true });
  }

  /**
   * Runs one turn to its end and reports how it ended. Never rejects: a failure is a notice and an error outcome. With
   * `gather`, the turn starts by waiting for the text it sends, which replaces the input's.
   */
  private async runTurn(live: Live, turn: RunningTurn, input: Input, gather?: () => Promise<string>): Promise<void> {
    const { text, hooked, spoken, line, waited } = input;
    // A command's message says what was typed for it, however long it waited; one sent again brings that with it.
    const typedLine = input.typedLine ?? line;
    const instead = shownInstead({ ...input, typedLine });
    // What the turn stores as the owner's (readied), known before its message is ready.
    const ownWords = input.mentions ? text : input.ownWords;
    const untyped = typedWords({ ownWords, typedLine }).trim() ? undefined : true;
    const { turnId } = turn;
    const { session } = live;
    cancelCapture(session.id);
    this.showNews(live);
    const typedBefore = lastTyped(session);
    const { savedId } = session;
    // A command's own reading counts from when its message is said, and before the model for it is chosen.
    if (input.read) session.egress.note(input.read);
    if (input.pins?.model) await session.learnWhereModelsRun(turn.controller.signal);
    const { unpin, kept } = pinForTurn(session, input.pins ?? {}, turnOf(input.steers));
    turn.images = input.images;
    this.emitController(live, turnId, {
      kind: 'turn.started',
      turnId,
      input: instead ?? pipedAlone(text) ?? text,
      ...optional({ line, imagesGone: input.imagesGone, untyped }),
      ...(input.images?.length ? { images: imageIds(input.images) } : {}),
    });
    if (kept && !turn.controller.signal.aborted) this.emitEvent(live, turnId, { type: 'notice', text: kept });
    // The model this turn answers with, when the command that started it names one.
    this.contextChanged(live);
    // The conversation's name from the moment its first message is sent. The save names it by the same rule, but no
    // client heard of that before the model's first step ended, and it sat in the list as untitled until then.
    const firstTitle = session.title === null ? titleFromText(instead ?? text) : null;
    if (firstTitle) this.statusChanged(live, { title: firstTitle });
    let outcome: 'done' | 'interrupted' | 'error' = 'done';
    let queued: true | undefined;
    let unsent = false;
    try {
      const toSend = gather ? await unlessStopped(turn.controller.signal, gather) : text;
      // Stopped while it was gathered: there is nothing to send, and nothing of the turn is kept to say so.
      if (toSend === undefined) this.emitEvent(live, turnId, { type: 'notice', text: BRIEFING_STOPPED, tone: 'info' });
      const ready =
        toSend === undefined ? undefined : await readied(session, { ...input, text: toSend }, turn.controller.signal);
      // A refused message sends nothing, as when a hook blocks one: the notice says why and what to change.
      if (ready && 'refused' in ready) {
        const text = input.steers ? session.sayRefused(ready.refused) : ready.refused;
        this.emitEvent(live, turnId, { type: 'notice', text });
      } else if (ready) {
        if (ready.notAttached) this.emitEvent(live, turnId, { type: 'notice', text: ready.notAttached });
        const events = live.session.run(ready.text, {
          signal: turn.controller.signal,
          approve: (req) => this.approve(live, turn, req),
          interactive: true,
          ...(ready.images?.length ? { images: ready.images } : {}),
          ...(hooked ? { hooked } : {}),
          ...(spoken ? { spoken } : {}),
          atThisMac: input.atThisMac,
          ownWords: ready.ownWords,
          unread: input.unread,
          ...optional({ label: input.label, typedLine, waited, imagesGone: input.imagesGone, steers: input.steers }),
          steering: this.steering(live, turn),
        });
        for await (const event of events) {
          turn.call = runningAfter(event, turn.call);
          turn.reading = event.type === 'reading' ? event : undefined;
          this.emitEvent(live, turnId, projectEvent(event));
          if (MAY_CHANGE_CONTEXT.has(event.type)) this.contextChanged(live);
        }
        // Stopped before a hook had let it through: it waits, ahead of the rest, for the owner to send, edit or drop.
        // A briefing has no words of theirs to keep.
        if (session.unsent && !gather) {
          unsent = true;
          if (this.waitsAgain(live, input)) queued = true;
        }
      }
      outcome = turn.controller.signal.aborted ? 'interrupted' : 'done';
    } catch (e) {
      // An interrupt that lands while the model answers makes the request throw. The owner stopped that turn: it
      // ends as interrupted, as one stopped at an approval does, so the queue waits for them.
      const { aborted } = turn.controller.signal;
      outcome = aborted ? 'interrupted' : 'error';
      // As the terminal says it: what a stopped step throws ("This operation was aborted") names no stop.
      const said = aborted ? { text: INTERRUPTED } : { text: messageOf(e), tone: 'error' as const };
      this.emitEvent(live, turnId, { type: 'notice', ...said });
    }
    if (live.turn === turn) live.turn = undefined;
    // The number of the message the turn stored, said only now that it is in the conversation: a message a hook
    // blocked was never stored and gets none, so the next one is not numbered one too high on the page.
    const typed = lastTyped(session);
    const stored = typed > typedBefore ? { turn: typed } : {};
    if (waited && !stored.turn && !unsent) this.neverSent(live, waited);
    // Stop, or a close, that came as the turn ended for it: the message waits on.
    const follows = outcome === 'done' && !live.closing ? turn.endsFor : undefined;
    const goesOn = follows && (true as const);
    if (turn.endsFor && !follows) this.waitsAgain(live, turn.endsFor);
    this.emitController(live, turnId, {
      kind: 'turn.ended',
      turnId,
      outcome,
      ...stored,
      ...optional({ queued, goesOn }),
    });
    // A first message that was refused or blocked was never stored, so there is nothing for its title to name.
    if (firstTitle && live.session.title === null) this.statusChanged(live, { title: '' });
    // The command's pins as they are by now: the turn left the model they name if that one may not have the message.
    const { pins } = session;
    // Only after turn.ended: a page puts the model of the last status before it under the answer.
    unpin();
    // It went on as a second copy: that has a name of its own, and what still waits is saved with it.
    if (session.savedId !== savedId) {
      this.statusChanged(live);
      this.queueChanged(live);
    }
    // The hand-over gives the first model back when the turn ends, and a turn that stopped early may have dropped
    // output without another request to follow.
    this.contextChanged(live);
    // Facts about the owner are saved a little after the turn, unless another turn starts first (memory.capture).
    // Saying so is routine, not a problem, so the notice is information (the terminal draws it with a tick).
    scheduleCapture(live.session.config, liveSource(live.session), (saved) =>
      this.emitEvent(live, undefined, { type: 'notice', text: captureNotice(saved), tone: 'info' }),
    );
    // The next queued message runs once this turn has ended. After a stop the terminal goes on with its queue too; a
    // client can show what waits and offer to send it, so here that is left to the owner.
    if (outcome === 'interrupted' || unsent) this.holdQueue(live);
    // A close can still have come with the frame: then the message waits in the conversation.
    // It goes on with this turn's work, so also on the model that a command named for that.
    else if (follows && !live.closing)
      this.startTurn(live, { ...follows, pins: follows.pins ?? pins, steers: true }, { carriesOn: turnId });
    else if (follows) this.waitsAgain(live, follows);
    else this.runQueued(live);
    this.dropUnsaid(live);
  }

  /** The owner stopped what ran: the messages left waiting go only when they send one (sendQueued). */
  private holdQueue(live: Live): void {
    const wasNext = live.next !== undefined;
    live.next = undefined;
    // Nothing to hold back, but the turn may have saved the conversation for the first time since they were queued.
    if (!wasNext && live.queue.every((input) => input.heldWith)) this.refreshQueue(live);
    else {
      live.queue = heldBack(live.queue);
      this.queueChanged(live);
    }
  }

  /**
   * Takes in what another window added to the conversation (Session.catchUp), and draws it for every client. Not while
   * a turn or a command works on it: its save settles that. `reopened` when a page opens the conversation afresh.
   */
  catchUp(o: { reopened?: boolean } = {}): void {
    if (this.live && !held(this.live)) this.showNews(this.live, o);
  }

  /** Takes it in and draws it, as `catchUp` does, and brings the queue up to date. Whether there was anything to draw. */
  private showNews(live: Live, o?: { reopened?: boolean }): boolean {
    const notice = live.session.catchUp(o);
    if (notice) this.redraw(live);
    this.refreshQueue(live);
    if (!notice) return false;
    this.viewer?.follow(live.session.viewer3d);
    this.mockups?.follow(live.session.mockups);
    this.statusChanged(live);
    this.emitEvent(live, undefined, { type: 'notice', text: notice, tone: 'info' });
    return true;
  }

  /**
   * Draws the transcript again from the conversation as it is now. The replay ends with the last turn's turn.ended, so
   * while a command holds the conversation the clients are told again that quail works, as replayForReset does.
   */
  private redraw(live: Live): void {
    this.emitController(live, undefined, { kind: 'transcript.reset' });
    this.replayInto(live);
    this.tellSettingsProblems(live);
    if (held(live)) this.statusChanged(live, { busy: true });
  }

  /**
   * Start the message that was sent into the turn that has just ended, or else the oldest one that waits for quail and
   * not for the owner, when nothing holds the conversation. A command still being written holds it from now on, so
   * nothing goes before it; one that came back unwritten is written now.
   */
  private runQueued(live: Live): void {
    if (held(live) || this.live !== live || live.closing) return;
    // Another engine on the same conversation may have sent or dropped it meanwhile.
    this.refreshQueue(live);
    const pressed = nextIndex(live);
    if (pressed !== undefined && live.next) letGo(live, live.queue[pressed], live.next.sender);
    live.next = undefined;
    const index = pressed ?? live.queue.findIndex((input) => !input.heldWith);
    if (index < 0) return;
    const { writing } = live.queue[index];
    if (writing) {
      this.prepare(live, writing, 'preparing', live.queue.splice(index, 1)[0]);
      this.queueChanged(live);
      return;
    }
    if (isUnwritten(live.queue[index])) {
      void this.writeFollower(live, index);
      return;
    }
    const next = this.takeToSend(live, index);
    this.queueChanged(live);
    if (next) this.startTurn(live, next);
    else this.runQueued(live);
  }

  /** writeWaiting for a command whose turn came by itself: nobody waits for a reply, so the conversation says why. */
  private async writeFollower(live: Live, index: number): Promise<void> {
    const { line } = live.queue[index];
    const served = await this.writeWaiting(live, index);
    if (served.ok || served.error.code !== 'invalid') return;
    this.sayStillWaits(live, line ?? '', served.error.message);
  }

  /** A command could not be prepared and nobody waits for the reply that says so. */
  private sayStillWaits(live: Live, line: string, why: string): void {
    this.emitEvent(live, undefined, {
      type: 'notice',
      text: `${nameInOneLine(line)} was not sent and still waits. ${why}`,
    });
  }

  /**
   * The engine's approval hook. Offers exactly the terminal's answers, and returns only what the broker accepts from
   * them. An interrupt, a close or a lost app settles it 'no' inside the broker; otherwise it waits
   * for the user, however long they take.
   *
   * A question (ask_user) rides the same route: the frame carries the question, the answers offered are a pick (or
   * ticks, when it takes several options), the user's own words and a skip, and the broker is told how many options
   * there are, so an answer settles it only when it names options the frame listed.
   *
   * Once the turn is interrupted it answers 'no' without asking: some engine paths (automatic checks, plans,
   * subagents) can still reach here, and a fresh prompt for a turn the user stopped could be clicked through.
   */
  private async approve(live: Live, turn: RunningTurn, req: ApprovalRequest): Promise<ApprovalAnswer> {
    if (turn.controller.signal.aborted) return 'no';
    const { turnId } = turn;
    const choices = acceptedAnswers(req);
    // A copy, so the frame kept for a late client's replay cannot change under it. The broker counts the options of
    // this same copy: an answer can only name options the frame listed.
    const question = req.question && { ...req.question, options: [...req.question.options] };
    const { decisionId, answer } = this.broker.open({
      sessionId: live.session.id,
      turnId,
      offered: choices,
      ...optional({ picks: question?.options.length }),
    });
    const requested = approvalFrame(req, decisionId, choices, question);
    live.approvals.set(decisionId, { turnId, requested });
    this.emitController(live, turnId, requested);
    const settled = await answer;
    live.approvals.delete(decisionId);
    this.emitController(live, turnId, { kind: 'approval.answered', decisionId, answer: settled });
    return settled;
  }

  /**
   * Stops a running turn and any command changing the conversation (/compact), settles the turn's decisions 'no',
   * and waits for them to end, so the session can be saved as they left it, with the messages still queued. A command
   * whose message was still being written is one of those from here on.
   */
  private retire(live: Live): Promise<void> {
    live.retired ??= this.end(live);
    return live.retired;
  }

  private async end(live: Live): Promise<void> {
    live.closing = true;
    this.withdrawPrompts(live);
    const running = live.turn;
    running?.controller.abort();
    const commands = [...live.working];
    live.queue = [...beingWritten(live), ...live.queue];
    for (const [stop, command] of commands) {
      command.input = undefined;
      stop.abort();
    }
    for (const { writing } of live.queue) writing?.abort();
    this.broker.cancelAll(live.session.id);
    await running?.done;
    await Promise.all(commands.map(([, { ended }]) => ended));
    // A retry whose files were back already has sent its message, which ends as it starts.
    await live.turn?.done;
    live.session.save();
    this.syncQueue(live);
    const [waiting] = live.queue;
    // An empty one that nothing waits in any more goes, but not while another window may go on in it.
    if (!waiting && this.openInAnother(live)) return;
    if (!live.session.keepUnsaid(waiting && queueLabel(waiting))) return;
    this.syncQueue(live);
    // Another window had taken what waited here (store.claimMessage).
    if (!live.queue.length) live.session.keepUnsaid(undefined);
  }

  /** Whether another running engine has the conversation open too; assumed when the database can't say. */
  private openInAnother(live: Live): boolean {
    const uid = live.session.savedUid;
    try {
      return uid !== undefined && store.openElsewhere(uid, this.engine);
    } catch {
      return true;
    }
  }

  private forget(live: Live): void {
    if (this.live !== live) return;
    this.viewer?.close();
    this.mockups?.close();
    letGoOfModel(live.session);
    void live.session.browser?.forget();
    this.live = undefined;
  }

  private liveFor(sessionId: string): Live | undefined {
    return this.live?.session.id === sessionId ? this.live : undefined;
  }

  private emitEvent(live: Live, turnId: string | undefined, event: AgentEvent): void {
    this.sendEvent(live, { event }, turnId);
  }

  private emitController(live: Live, turnId: string | undefined, controller: Controller): void {
    this.sendEvent(live, { controller }, turnId);
  }

  private emitControllerFor(sessionId: string, controller: Controller): void {
    const live = this.liveFor(sessionId);
    if (live) this.emitController(live, undefined, controller);
  }

  /**
   * Sends one event frame. A live frame is stamped with the time now; a replayed line passes `replayed` with the time
   * its saved message has, which may be none. `onlyFor` names the request whose client alone should get the frame (see
   * HostOptions.sendEffect).
   */
  private sendEvent(
    live: Live,
    body: { event: AgentEvent } | { controller: Controller },
    turnId?: string,
    replayed?: { at: number | undefined },
    onlyFor?: string,
  ): void {
    live.seq += 1;
    const at = replayed ? replayed.at : Date.now();
    const frame = {
      kind: 'event' as const,
      sessionId: live.session.id,
      seq: live.seq,
      ...(turnId === undefined ? {} : { turnId }),
      ...(at === undefined ? {} : { at }),
      ...body,
    };
    // The frame still takes its seq, so the stream stays in order; a client that never receives it sees a gap, which
    // the page already tolerates (it only skips what it has folded).
    if (onlyFor !== undefined && this.sendEffect) this.sendEffect(frame as EventFrame, onlyFor);
    else this.send(frame as EventFrame, { replayed: replayed !== undefined });
  }

  private reply(requestId: string, served: Served): void {
    if (served.ok) this.send({ kind: 'reply', requestId, ok: true, result: served.result });
    else this.send({ kind: 'reply', requestId, ok: false, error: served.error });
  }
}

/** The host's sender as the message pipeline takes it: only the folders, never anything that widens what is read. */
const messageSender = (sender: Sender): MessageSender =>
  sender.mentionRoots ? { mentionRoots: sender.mentionRoots } : {};

/**
 * A turn's message as the model gets it. One that a retry or an edit readied before the cut (`attached`) goes as it
 * is; anything else goes through readyMessage now: the owner's words (`mentions`) have what they name attached under
 * the sender's limits, quail's own text attaches nothing, and either is refused when its images can't go. `stop` ends
 * the wait for the server, which is asked whether the model sees images: the turn then takes the message, so that it
 * is in the conversation, and stops before the model has it.
 */
async function readied(session: Session, input: Input, stop: AbortSignal): Promise<Readied> {
  if (input.attached !== undefined) {
    const images = input.images?.length ? { images: input.images } : {};
    return { text: input.attached, ...images, ownWords: input.ownWords, notAttached: input.notAttached };
  }
  const own = input.mentions ? { own: {} } : {};
  const draft = { text: input.text, images: input.images, ...own };
  return readyMessage(session, draft, messageSender(input.mentions ?? {}), (model, config) =>
    unlessStopped(stop, () => visionRefusal(model, config)),
  );
}

/** A message as it joins the queue. */
const joining = (input: Input): Input => ({ ...input, id: randomUUID() });

/** Holds back the messages that aren't yet, all of them together (Input.heldWith). */
function heldBack(queue: Input[]): Input[] {
  const heldWith = Symbol('held back');
  return queue.map((input) => ({ ...input, heldWith: input.heldWith ?? heldWith }));
}

/** The messages waiting in a saved conversation (store.changeQueue), as they join a queue here: only the owner sends them. */
const keptQueue = (saved: string | null): Input[] =>
  heldBack(savedQueue(saved)).map((input) => ({ ...input, kept: true }));

/** The names of the messages that the saved conversation holds when `queue` was saved in it (queueToSave). */
const savedIds = (queue: Input[]): Set<string> => new Set(queue.flatMap(({ id }) => (id ? [id] : [])));

/** The command that holds the conversation while its message is written (Live.working), if one does. */
const beingWritten = (live: Live): Input[] => [...live.working.values()].flatMap(({ input }) => (input ? [input] : []));

/** Ends the writing of each command that is not in `queue` any more: another engine sent or dropped it. */
function letGoOf(live: Live, queue: ReadonlySet<Input>): void {
  for (const input of live.queue) if (!queue.has(input)) input.writing?.abort();
  for (const [writing, command] of live.working) {
    if (!command.input || queue.has(command.input)) continue;
    command.input = undefined;
    writing.abort();
  }
}

/** The place in the queue of the message that was sent into the running turn (Live.next), while it still waits. */
function nextIndex({ queue, next }: Live): number | undefined {
  const index = next ? queue.findIndex(({ id }) => id === next.id) : -1;
  return index < 0 ? undefined : index;
}

/** A queued message as `sender` sends it, which nothing holds back any more. */
const goesBy = (queued: Input, sender: Sender): Input => ({ ...sentBy(queued, sender), heldWith: undefined });

/**
 * Lets the messages that were held back together with `named` follow it, on the word of the client that sends that one.
 * Sending one says nothing about the ones held back at another time, so those still wait.
 */
function letFollowersGo(live: Live, named: Input, sender: Sender): void {
  live.queue = live.queue.map((queued) => (queued.heldWith === named.heldWith ? goesBy(queued, sender) : queued));
}

/** Lets `named` go where it stands in the queue, and those that were held back together with it. */
function letGo(live: Live, named: Input, sender: Sender): void {
  if (named.heldWith) letFollowersGo(live, named, sender);
  else live.queue = live.queue.map((queued) => (queued === named ? goesBy(queued, sender) : queued));
}

/** The frame that lists the messages waiting in a conversation. */
const queueFrame = (live: Live) => {
  const { queue } = live;
  const forOwner = queue.flatMap((input, i) => (input.heldWith ? [i] : []));
  const ids = queue.map((input) => input.id ?? '');
  const images = queue.map((input) => input.images?.length ?? 0);
  return {
    kind: 'queue.updated' as const,
    items: queue.map(queueLabel),
    ...(ids.length ? { ids } : {}),
    ...(forOwner.length ? { forOwner } : {}),
    ...(images.some((n) => n > 0) ? { images } : {}),
    ...optional({ next: nextIndex(live) }),
  };
};

/**
 * The commands a client is refused, and /help there leaves out: they swap the conversation for another, and a client
 * opens an earlier one itself (session.open with resume).
 */
const OPENED_BY_CLIENT = new Set(['/resume', '/sessions']);

/*
 * A page carries out /say itself (web/src/voice/say.ts): it speaks on the device it is open on, by a switch kept
 * there, and voice.speak here only has the terminal speak. A page from before that still sends the line. The reply
 * reaches that page alone, and says where its switch is instead of claiming to have turned it.
 */
const SAY_ON_AN_OLD_PAGE =
  'Reload this page to use /say, or turn on "Read answers aloud on this device" in Settings ▸ Voice, which is there when quail can speak.';
const SAY_NOT_HERE = 'Answers are read aloud only in the terminal, in the desktop app and on quail web.';
const SAY_HELP = 'read finished answers aloud on this device: /say, /say stop';

/** What a press on a waiting message is answered with when another window had taken it. */
const TAKEN_ELSEWHERE = 'That message was already sent or removed in another window.';

/** What the conversation says of a briefing the owner stopped before there was anything to ask the model. */
const BRIEFING_STOPPED =
  "You stopped today's briefing while it gathered its data. To try again, choose Today's briefing on the New page.";

/**
 * What a command that holds the conversation can be doing: changing it (CommandHost.working), writing a message, or
 * getting one ready to be sent again (CommandHost.prepare).
 */
type WorkingPhase = Parameters<CommandHost['working']>[0] | 'preparing' | 'resending';

/** A client's CommandHost, which always gets a message ready before a command cuts the conversation. */
type ClientHost = CommandHost & Required<Pick<CommandHost, 'prepare'>>;

/** What a command wrote for the model, with what to tell the owner of it, or why it could not. */
type Written = Expansion | { error: string };

/** `input` with the message its command wrote, and what goes with that: its pins, and what its shell part read. */
const asWritten = (input: Input, { text, pins, read }: Expansion): Input => ({
  ...input,
  text,
  ...optional({ pins, read }),
});

/** Writes a command's message: runs its shell parts, or asks its MCP server. */
type Writer = (signal: AbortSignal) => Promise<Written>;

/** What `work` wrote, or undefined once `signal` ends it. */
const writtenBy = (work: Writer, signal: AbortSignal): Promise<Written | undefined> =>
  unlessStopped(signal, () => work(signal)).catch((e) => ({ error: messageOf(e) }));

const closedBefore = (cmd: string) => `The conversation was closed before ${cmd} was ready.`;

/** The reply for a command that has no message: why it could not write one, or that the owner stopped it. */
const notWritten = (cmd: string, written: Written | undefined): Served =>
  written && 'error' in written
    ? failure('invalid', written.error)
    : failure('cancelled', `You stopped ${cmd} before its message was ready, so it was not sent.`);

/** Said of a picture /image has started, by a client that can't show the drawing itself. */
const DRAWING = 'The picture is on the Pictures page once it is drawn.';

/** Each phase in words: the command that starts it, and what quail is doing and will have done. */
const PHASES: Record<WorkingPhase, { command: string; doing: string; done: string }> = {
  compacting: { command: '/compact', doing: 'summarizing this conversation', done: 'summarized this conversation' },
  rewinding: { command: '/rewind', doing: 'putting the files back', done: 'put the files back' },
  drawing: { command: '/image', doing: 'drawing a picture', done: 'drawn the picture' },
  asking: {
    command: '/tell-me-when',
    doing: 'reading what you want to hear of',
    done: 'read what you want to hear of',
  },
  preparing: { command: '', doing: 'preparing a command', done: 'prepared a command' },
  resending: { command: '', doing: 'getting a message ready', done: 'got a message ready' },
};

/** Whether what holds the conversation is putting files back, which can't be left halfway: Stop does not end it. */
const filesGoingBack = (live: Live): boolean =>
  live.turn === undefined && [...live.working.values()].some((w) => w.phase === 'rewinding');

/**
 * `busy` as clients are told it (1.25): with the line of a command that is being written, and with `canStop: false`
 * while Stop would end nothing.
 */
function busyFields(live: Live, busy: boolean): { busy: boolean; canStop?: boolean; command?: string } {
  if (!busy) return { busy };
  return { busy, ...optional({ command: preparing(live)?.line }), ...(filesGoingBack(live) ? { canStop: false } : {}) };
}

/**
 * Why `cmd` was refused for running into a turn or a command that holds the conversation. With no turn running,
 * "Stop the turn first" would point at nothing: name what is running instead.
 */
function mustWait(live: Live, cmd: string): string {
  const running = [...live.working.values()][0];
  if (live.turn || !running) return `${cmd} has to wait until quail is done. Stop the turn first.`;
  const { command, doing, done } = PHASES[running.phase];
  const wait = filesGoingBack(live) ? 'Wait for it to finish.' : 'Wait for it to finish, or press Stop.';
  if (cmd === command) return `quail is already ${doing}. ${wait}`;
  return `${cmd} has to wait until quail has ${done}. ${wait}`;
}

/**
 * A queued message as a client names it: its place in the queue when the client saw it, its words, and its id (1.25),
 * which an older page doesn't send.
 */
type QueuedName = { index: number; text: string; id?: string };

/** Where in the queue the message a client names is. With an id it is that message or none; else see queuedAt. */
function queuedIndex(queue: readonly Input[], at?: QueuedName): number | undefined {
  if (at?.id === undefined) return queuedAt(queue.map(queueLabel), at);
  const index = queue.findIndex((input) => input.id === at.id);
  return index < 0 ? undefined : index;
}

/**
 * Where in the queue `queue.recall` takes from: the newest message when the client names none; else the message
 * with the words it saw at `index`, at that place or the nearest before it, since the queue only shrinks from the
 * front or by a recall. Undefined when there is no such message: it has gone to quail, or was taken already. Never
 * another message that has come to sit at the place.
 */
export function queuedAt(queue: readonly string[], at?: QueuedName): number | undefined {
  if (!at) return queue.length > 0 ? queue.length - 1 : undefined;
  for (let i = Math.min(at.index, queue.length - 1); i >= 0; i--) if (queue[i] === at.text) return i;
  return undefined;
}

/**
 * The approval.requested frame for a request, as every client gets it (inPlainSight). A call that acts for the owner
 * carries what it would do (`shown`) in place of its arguments and its preview: those say the same in a tool's words,
 * and a second account of it beside the first is one the owner may read instead.
 */
export function approvalFrame(
  req: ApprovalRequest,
  decisionId: string,
  choices: Array<ChoiceAnswer | 'no'>,
  question?: ApprovalRequest['question'],
): Extract<Controller, { kind: 'approval.requested' }> {
  const { shown } = req;
  return inPlainSight({
    kind: 'approval.requested' as const,
    decisionId,
    tool: req.tool.name,
    label: req.label,
    risk: req.risk,
    ...optional({ preview: shown ? undefined : req.preview }),
    ...optional({ reason: req.reason, rule: req.rule, agent: req.agent }),
    ...optional({ args: shown ? undefined : approvalArgs(req) }),
    ...(choices.includes('edit') && typeof req.args.command === 'string' ? { command: req.args.command } : {}),
    ...(keepsRunning(req) ? { background: true as const } : {}),
    // A sandbox rerun's 'always' remembers a prefix; the terminal names it there, and the frame lets a page do so too.
    ...optional({ rerunPrefix: req.sandboxBlocked?.prefix || undefined }),
    ...optional({ question }),
    ...optional({ shown }),
    choices,
  });
}

/** The parts of an approval frame a client shows in words. */
interface ApprovalWords {
  tool: string;
  label: string;
  preview?: string;
  reason?: string;
  rule?: string;
  rerunPrefix?: string;
  shown?: EffectShown;
}

/**
 * An approval as a client draws it: the characters that can't be seen in what it says would run or change, why it
 * asks and what a grant would allow, written as escapes, so a card shows all of it, in the order it is written.
 * `command` is left as it is: it is what the owner edits, and sending it back unchanged must run what was asked about.
 */
export function inPlainSight<T extends ApprovalWords>(card: T): T {
  const shown = (text: string | undefined) => (text === undefined ? undefined : writtenOut(text));
  return {
    ...card,
    label: writtenOut(card.label),
    ...optional({
      preview: card.preview === undefined ? undefined : shownPreview(card.tool, card.preview),
      reason: shown(card.reason),
      rule: shown(card.rule),
      rerunPrefix: shown(card.rerunPrefix),
      shown: card.shown && effectInPlainSight(card.shown),
    }),
  };
}

/**
 * What an act would do, written out field by field as the terminal's box writes it (assistantcard.ts): what stands on
 * one line (the title, each row, a file's name and place) on that line, and the text and the start of each file as
 * prose. Built key by key, so that nothing the strict frame doesn't know can ride along.
 */
function effectInPlainSight({ title, rows, body, files }: EffectShown): EffectShown {
  return {
    title: inOneLine(title),
    rows: rows.map(({ label, value }) => ({ label: inOneLine(label), value: inOneLine(value) })),
    ...optional({ body: body === undefined ? undefined : writtenOut(body, { prose: true }) }),
    ...optional({ files: files?.map(fileInPlainSight) }),
  };
}

const fileInPlainSight = ({ name, path, size, sha256, start }: FileShown): FileShown => ({
  ...{ name: inOneLine(name), path: inOneLine(path), size, sha256 },
  ...optional({ start: start === undefined ? undefined : writtenOut(start, { prose: true }) }),
});

/**
 * What a refusal calls the decisions that wait for the owner: "A question" when each is one the model asked with
 * ask_user (its approval.requested frame carries the question, and the page draws a question card for it), else
 * "An approval". A decision with no frame kept reads as an approval, the stricter of the two to leave waiting.
 */
function waitingDecision(live: Live, decisionIds: readonly string[]): 'A question' | 'An approval' {
  const asked = (id: string) => live.approvals.get(id)?.requested.question !== undefined;
  return decisionIds.length > 0 && decisionIds.every(asked) ? 'A question' : 'An approval';
}

/**
 * Whether a turn or a command that changes the conversation is running: nothing else may start or cut it. A command
 * leaves out what it holds itself (`own`).
 */
function held(live: Live, own?: AbortController): boolean {
  return live.turn !== undefined || live.working.size > (own && live.working.has(own) ? 1 : 0);
}

/** The command that holds the conversation while its message is written, if one does. One that was stopped is none. */
function preparing(live: Live): Input | undefined {
  return [...live.working].find(([stop]) => isPreparing(live, stop))?.[1].input;
}

/** Whether `stop` ends the writing of a command that holds the conversation, and hasn't yet. */
const isPreparing = (live: Live, stop: AbortController): boolean =>
  live.working.get(stop)?.input !== undefined && !stop.signal.aborted;

/** What is said of a command that was stopped before its message was written. */
const stoppedNotice = (line: string) =>
  `You stopped ${parseSlash(line).cmd} before its message was ready, so it was not sent.`;

/**
 * A status.changed frame for the session as it is now, saying `busy` when given, and with `busy: true` which command
 * is being prepared. `title` stands in while the session has none: the first message's as its turn starts, or '' for a
 * conversation that just lost its one (/clear). The field is only ever sent when there is a title, so without the ''
 * a client would keep showing the old one; every client treats an empty title as none.
 */
function statusFrame(
  live: Live,
  o: { busy?: boolean; title?: string } = {},
): Extract<Controller, { kind: 'status.changed' }> {
  const { session } = live;
  return {
    kind: 'status.changed',
    mode: session.mode,
    auto: session.auto,
    planMode: session.planMode,
    model: session.model,
    think: session.think,
    thinkLevels: levelsOf(session),
    ...optional({ title: session.title ?? o.title }),
    ...contextFigures(session),
    ...(o.busy === undefined ? {} : busyFields(live, o.busy)),
  };
}

/** The number of the newest message the owner typed in the conversation, 0 when there is none. */
function lastTyped(session: Session): number {
  return session.conversation.view.numbering.turns + userTurns(session.conversation.view.messages).length;
}

/**
 * The protocol's code for each reason a revision is refused. A number that names no message is `notFound`; a retry
 * of a message that is no longer the last, or a conversation someone else changed meanwhile, means the client's view
 * is out of date (`stale`); a message that can no longer be changed or would not be sent (a hook blocks it), or
 * files that could not be put back, is `unavailable`.
 */
const REFUSAL_CODES: Record<RefusalReason, ErrorCode> = {
  busy: 'busy',
  changed: 'stale',
  send: 'unavailable',
  nothing: 'notFound',
  unknown: 'notFound',
  empty: 'invalid',
  notLast: 'stale',
  compacted: 'unavailable',
  shape: 'unavailable',
  files: 'unavailable',
};

/** The call running once `event` is out, `call` being the one before it. A step runs its calls one after another. */
function runningAfter(event: AgentEvent, call: CallStart | undefined): CallStart | undefined {
  if (event.type === 'tool_start') return event;
  return event.type === 'tool_end' ? undefined : call;
}

/**
 * The event as the app receives it. A tool result drops `display` (ANSI colour codes the app can't use) and an output
 * over OUTPUT_LIMIT_CHARS is cut and marked `truncated`. The row of what a call did for the owner (`effect`) goes along
 * only while the row with that id has the key kept with it (isKeptRow), and the key never does: after a database was put
 * back from an older copy the id can be another act's, and a page would offer that one's Undo. Every other event passes
 * through unchanged.
 */
export function projectEvent(event: AgentEvent): AgentEvent {
  if (event.type !== 'tool_end') return event;
  const { display: _display, effect, effectKey, ...rest } = event.result;
  const result = effect !== undefined && isKeptRow(effect, effectKey) ? { ...rest, effect } : rest;
  if (result.output.length <= OUTPUT_LIMIT_CHARS) return { ...event, result };
  const cut: ToolResult & { truncated: true } = {
    ...result,
    output: result.output.slice(0, OUTPUT_LIMIT_CHARS),
    truncated: true,
  };
  return { ...event, result: cut };
}

/** A saved conversation as replayFrames gives it, with each event as a client receives it (projectEvent). */
function replayedForClients(
  messages: Parameters<typeof replayFrames>[0],
  tools: ToolDef[],
  turnsBefore: number,
): ReplayBody[] {
  return replayFrames(messages, tools, turnsBefore).map((item) =>
    'event' in item.body ? { ...item, body: { event: projectEvent(item.body.event) } } : item,
  );
}

/**
 * The saved session a session.open names, or undefined when it names none. `null` means it named one that doesn't
 * exist. `continue` is looked up only when `resume` is absent, as the CLI does. Throws the store's DamagedSession
 * for one whose saved messages cannot be read; `continue` then does not go on to an older conversation.
 */
function resumedSession(params: Extract<RequestFrame, { method: 'session.open' }>['params']) {
  if (params.resume !== undefined) return store.loadSession(params.resume) ?? null;
  if (params.continue) return store.latestSession(params.mode, params.cwd);
  return undefined;
}

/** The saved mode when it is one a client can open; anything else falls back to chat. */
function savedMode(mode: string | undefined): Mode | undefined {
  return isMode(mode) ? mode : undefined;
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function optional<T extends Record<string, unknown>>(fields: T): Partial<T> {
  return Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined)) as Partial<T>;
}

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * Why a document can't go to the client in one frame, or undefined when it fits. A frame over the limit is dropped
 * by the transport (the stdio helper logs it and the client hears nothing), and a document cut to fit would be sent
 * on as if it were whole, so both session.share and /export's save refuse with this sentence instead.
 */
export function tooLargeToSend(file: { name: string; text: string; mime?: string }): string | undefined {
  const bytes = Buffer.byteLength(JSON.stringify(file), 'utf8');
  if (bytes + REPLY_OVERHEAD_BYTES <= MAX_FRAME_BYTES) return undefined;
  const size = (bytes / MAX_FRAME_BYTES).toFixed(1);
  return [
    `This conversation is too large to send to the page whole (${size} MB; the limit is 1 MB).`,
    'Share one answer from its own menu instead.',
  ].join(' ');
}

/**
 * What session.share replies: the conversation as the file `/export` writes, for a client to save, copy or pass to
 * the system's share sheet. It reads the session and changes nothing.
 */
function shared(session: Session, format: ShareFormat): Served {
  const { messages } = session.conversation.view;
  if (!messages.length) return failure('unavailable', 'Nothing to share yet. Send a message first.');
  const file = conversationFile(namedAsRan(messages), session, format);
  const refusal = tooLargeToSend(file);
  return refusal ? failure('tooLarge', refusal) : ok<'session.share'>({ ...file });
}

/** What session.diff replies: the conversation's changes, cut to fit one frame. Reads the files, changes nothing. */
async function changesOf(session: Session, scope: 'session' | 'turn'): Promise<Served> {
  try {
    return ok<'session.diff'>(diffReply(await readChanges(session, scope)));
  } catch (e) {
    return failure('unavailable', `Couldn't get the diff: ${messageOf(e)}`);
  }
}

/**
 * What session.context replies. It reads the session and changes nothing. A budget that is not a count (an unusable
 * [context] setting) is refused: every share on the page would be of nothing.
 */
function contextOf(session: Session): Served {
  const context = sessionContext(session);
  if (!Number.isSafeInteger(context.budget) || context.budget <= 0)
    return failure(
      'unavailable',
      'quail does not know how much context this model has. Check [context] in config.toml.',
    );
  return ok<'session.context'>(context);
}

/**
 * The session.diff result for `changes`, its patch cut (fitPatch) so the reply frame stays under MAX_FRAME_BYTES. The
 * room is measured as JSON, where a quote, a tab or a newline takes more bytes than in the file, so when a patch
 * encodes too large the budget shrinks in proportion and the cut is made again.
 */
export function diffReply(changes: Changes): MethodResult<'session.diff'> {
  const room = MAX_FRAME_BYTES - REPLY_OVERHEAD_BYTES - Buffer.byteLength(JSON.stringify(changes.heading));
  const encoded = (patch: string) => Buffer.byteLength(JSON.stringify(patch), 'utf8');
  let budget = room;
  for (;;) {
    const fitted = fitPatch(changes.patch, budget);
    const size = encoded(fitted.patch);
    if (size <= room) {
      return fitted.truncated
        ? { heading: changes.heading, patch: fitted.patch, truncated: true }
        : { heading: changes.heading, patch: fitted.patch };
    }
    // Shrunk by how much the encoding grew the cut, and always by at least a byte, so this ends: an empty patch fits.
    budget = Math.min(budget - 1, Math.floor((budget * room) / size));
  }
}

/**
 * An ok reply to the method named as M, checked against its declared result (protocol/results.ts). M has no default
 * to infer from, so every call names its method.
 */
function ok<M extends Method = never>(result: NoInfer<MethodResult<M>>, after?: () => void): Served {
  return { ok: true, result, after };
}

function failure(code: ErrorCode, message: string): Served {
  return { ok: false, error: { code, message } };
}

/** The built-in commands a client is offered: those about this computer only at it. */
const commandsFor = (atThisMachine: boolean) => COMMAND_DESCRIPTORS.filter((d) => atThisMachine || !d.atThisMachine);

/**
 * command.list's reply: the built-ins as the shared descriptors give them, and the owner's own commands for a
 * conversation in `cwd` (undefined: no conversation, so no project's). The hub resolves `cwd` from a conversation the
 * client follows; this host from its one live conversation. `atThisMachine`: the client is at this computer.
 */
export function commandList(cwd: string | undefined, atThisMachine: boolean): MethodResult<'command.list'> {
  return {
    commands: commandsFor(atThisMachine).map((d) => ({
      name: d.name,
      aliases: [...d.aliases],
      help: d.help,
      waitsForIdle: d.waitsForIdle,
      category: d.category,
      args: d.args,
      destination: d.destination,
    })),
    own: ownCommands(cwd),
  };
}

function notFound(): Served {
  return failure('notFound', 'No open conversation has that session id. Open a session first.');
}

/** Said to a message sent after everything in its conversation has stopped, while the close still saves it. */
const CLOSING = 'This conversation is closing, so the message was not sent. Open it again to send it.';

function busy(message: string): Served {
  return failure('busy', message);
}
