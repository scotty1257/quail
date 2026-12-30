import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  type Stats,
  statSync,
} from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import type { Session } from '../agent/session';
import type { Surface } from '../autonomy/desk';
import type { Config } from '../config';
import { runsHere } from '../llm/providers';
import type { McpHost } from '../mcp/host';
import { cancelCapture, flushAllCaptures } from '../memory/capture';
import { realTarget } from '../pathutil';
import { noSchedulesHere, type Parts } from '../schedule/manage';
import * as store from '../store/db';
import { isInside } from '../tools/fs';
import { type ShownImage, singleQuoted, type ToolDef } from '../tools/registry';
import { imageMime, MAX_TOOL_IMAGE_BYTES, TOOL_IMAGE_DIR } from '../tools/toolimages';
import { AssistantService, type OwnKeeper } from './assistant';
import { changesSaved, type DataContext, type DataRequest, isDataRequest, serveData } from './data';
import { commandList, type HostInfo, type HostOptions, SessionHost } from './host';
import { type Asked, madeUnder, RequestMemory, whenLost } from './outcomes';
import { type PictureLine, PicturesService } from './pictures';
import type { ErrorCode } from './protocol/errors';
import {
  type Frame,
  isAssistantRequest,
  isPicturesRequest,
  isVoiceRequest,
  type PicturesRequest,
} from './protocol/frames';
import type { MethodResult, RequestOutcome } from './protocol/results';
import { CAPABILITIES, type Capability, DELETED_KEPT_MS, ONCE_METHODS } from './protocol/version';
import { MARKS_EVERY_MS, SEEN_WAIT_MS, UnseenReplies } from './unseen';
import { StatementUploads } from './uploads';
import { resolveVoiceEngine, type VoiceEngine, VoiceService } from './voice';
import { removedProject } from './workspace';

export type RequestFrame = Extract<Frame, { kind: 'request' }>;
type EventFrame = Extract<Frame, { kind: 'event' }>;

/**
 * One event frame from any conversation, for an observer (see SessionHub.observe): the conversation it belongs to, the
 * folder that conversation runs in (all a notification may name), and the frame itself.
 */
export interface ObservedEvent {
  sessionId: string;
  cwd: string;
  frame: Extract<Frame, { kind: 'event' }>;
}

/**
 * Controller events that are state rather than history, so the replay buffer doesn't keep them. The attach snapshot
 * carries the current viewer scene and mockups summary; and a snapshot or picture request replayed to a client that
 * attaches later could be answered long after it was over.
 */
const NOT_REPLAYED = new Set([
  'viewer.scene',
  'viewer.snapshot.requested',
  'mockups.changed',
  'mockup.picture.requested',
]);

/** How long a conversation with no client attached and no turn running stays open before it is saved and closed. */
export const IDLE_CLOSE_MS = 30 * 60_000;

export interface HubOptions {
  config: Config;
  /** The folders a conversation may run in. A session's folder must be inside one after symlinks are resolved. */
  roots: string[];
  /** Event frames kept per conversation for clients that reconnect (default 5000). */
  eventBuffer?: number;
  /** Default IDLE_CLOSE_MS; the tests shorten it. */
  idleCloseMs?: number;
  /** Default SEEN_WAIT_MS; the tests shorten it. */
  seenWaitMs?: number;
  /**
   * How often to read the marks of unseen replies again, which other processes write. Default MARKS_EVERY_MS on a Mac,
   * and never elsewhere: quail web in the cloud has no scheduled runs and no terminal beside it.
   */
  marksEveryMs?: number;
  /**
   * Speech in and out for the voice.* methods. Default: whisper.cpp and Qwen3-TTS, when both resolve for `config`
   * (resolveVoiceEngine), looked up once when first needed. `false` turns voice off; the tests pass a fake engine.
   */
  voice?: VoiceEngine | false;
  /** How long a voice clip may go without an append before it is dropped (default CLIP_IDLE_MS). */
  clipIdleMs?: number;
  /** Replaces the model list a session.open's model is checked against (see HostOptions.offeredModels; the tests). */
  offeredModels?: HostOptions['offeredModels'];
  /** Replaces what gathers today's briefing, which reads the owner's Calendar (see HostOptions.briefing; the tests). */
  briefing?: HostOptions['briefing'];
  /** What /connect answers on a server whose pages take no key (see HostOptions.keyAdvice). */
  keyAdvice?: HostOptions['keyAdvice'];
  /**
   * The MCP servers this engine runs (the desktop app's). Every session waits for their first start, and for a switch
   * or a restart under way, since their tools are part of the cached prompt prefix. Absent: the engine runs none
   * (quail web).
   */
  mcp?: McpHost;
  /** Replaces launchd and the program a scheduled question runs (see DataContext.mac; the tests). */
  mac?: Parts;
  /**
   * What works by itself in this process (the desktop app's). It is told of what the owner decides, and of each setting
   * that is saved, so it starts when it is switched on that way. Absent: the assistant works elsewhere (quail web).
   */
  keeper?: OwnKeeper;
  /** Replaces the line of pictures of this process (see PicturesParts; the tests). */
  pictures?: PictureLine;
}

/** Anything the hub can send frames to: a WebSocket, a test's array. */
export interface HubClient {
  send(frame: Frame): void;
  /**
   * One binary message to this client alone: the 3D part after a viewer.mesh reply. Only engine → client; a client
   * that sends binary is still refused (channel.ts). Absent on a client that can't take binary.
   */
  sendBinary?(bytes: Uint8Array): void;
  /** The most bytes one binary message may carry to this client; without it, sendBinary is never used. */
  maxBinaryBytes?: number;
}

/** What the transport knows about a client that the client's frames can't be trusted to say. */
export interface HubClientOptions {
  /**
   * The desktop app's own window on this machine, which may change machine settings (see OPERATOR_ONLY in data.ts).
   * Only a transport that can't be reached from a browser sets it; the WebSocket never does. Default false.
   */
  operator?: boolean;
  /**
   * Names the sign-in the client came with, the same after a reconnect, so it can be told what became of its delete or
   * its undo (request.outcome). The clients of a transport that serves one owner alone, as the desktop app's does, have none.
   */
  signIn?: string;
  /**
   * Whether the owner behind that sign-in confirmed in the last five minutes, with their passkey, that it is them.
   * Asked at each request, as it runs out. Absent: they never did.
   */
  fresh?: () => boolean;
}

/** One client's connection to the hub. */
export interface HubConnection {
  /** Serve one request. Always sends one reply for its requestId and never throws. */
  handle(frame: RequestFrame): Promise<void>;
  /** The client went away. Its conversations keep running. */
  detach(): void;
}

/** One running conversation: its host, the clients watching it, and its recent frames. */
interface Conversation {
  /** The id it is registered under in the hub. */
  id: string;
  host: SessionHost;
  clients: Set<Client>;
  /** The newest event frames, oldest first, at most eventBuffer of them. */
  buffer: EventFrame[];
  /**
   * The seq from which every frame the buffer keeps is still in it: one past the last one dropped for room, or the
   * first seq after the conversation was registered. Not buffer[0].seq, which NOT_REPLAYED frames would push forward
   * and so make a client that missed nothing look as if it missed something.
   */
  keptFrom: number;
  /** Names this engine: a conversation reopened after a close or restart numbers its frames from 1 under a new one. */
  generation: string;
  /** The title its last status gave: a first message names it before the session has the title. */
  title?: string;
  /** The last turn that ended here with something to see (noteEnded): a page that shows only an older one is late. */
  replied?: string;
  idleTimer?: NodeJS.Timeout;
}

/** A conversation as a menu names it. The title is null while it has none. */
export interface ListedConversation {
  sessionId: string;
  title: string | null;
  cwd: string;
}

/** The conversations with something to come back for (SessionHub.lists), each in the first list that it belongs in. */
export interface ConversationLists {
  waiting: ListedConversation[];
  running: ListedConversation[];
  unseen: ListedConversation[];
}

/** Whether a conversation is running, and whether an approval or a question waits for its owner. */
interface Activity {
  running: boolean;
  waiting: boolean;
}

const AT_REST: Activity = { running: false, waiting: false };

/** Whether turn `a` is older than `b`, by the number in their ids (t1, t2 and on); no when either is unknown. */
const isBefore = (a: string | undefined, b: string | undefined): boolean =>
  a !== undefined && b !== undefined && Number(a.slice(1)) < Number(b.slice(1));

/** Where the owner is, by their connection. What the assistant and the settings let them do goes by this. */
const surfaceOf = ({ operator, fresh }: Client): Surface => (operator ? 'desktop' : fresh() ? 'passkey' : 'web');

/** Nobody confirmed anything. */
const never = () => false;

interface Client {
  id: number;
  out: HubClient;
  /** Set by the transport when the client attached; nothing a frame says changes it. */
  operator: boolean;
  /** Its sign-in, also from the transport; '' when that has none. */
  signIn: string;
  /** Whether its owner confirmed lately, from the transport as well. */
  fresh: () => boolean;
  /** The conversations this client follows: it opened or attached to them. */
  following: Set<string>;
  /** Set when the transport detached it: a request still waiting on a host must not add it to a conversation. */
  detached: boolean;
  /** Ends the search the client asked for last. */
  search?: AbortController;
  /** The bank statements it is sending, which go when it does. */
  uploads: StatementUploads;
}

/**
 * The engine process behind `quail web`: it runs many conversations at once and lets clients come and go. Each
 * conversation is a SessionHost whose frames the hub fans out to every client following it and keeps in a ring
 * buffer, so a client that reconnects gets what it missed (or a replay, when it missed more than the buffer holds).
 *
 * Security: this is the gate between a browser and the engine. A conversation runs only in a folder inside the
 * configured roots after symlinks are resolved, and a client can act only on a conversation it opened or attached to.
 * An approval is still answered once (the host's broker), whichever client answers it. Only a client its transport
 * attached as the operator (the desktop app, never the WebSocket) may change the machine settings, and what the
 * assistant's methods let a client do goes by where its transport says the owner is (surfaceOf). The pictures drawn on
 * this Mac are the operator's alone: no other client is served any of their methods or told of one. An observer sees
 * every conversation's event frames but is handed only copies of them, never a way to act on a conversation. A voice
 * clip answers only to the client that started it (voice.ts), and voice.* is refused unless the hub offers `voice`.
 */
export class SessionHub {
  private readonly config: Config;
  private readonly roots: string[];
  private readonly eventBuffer: number;
  private readonly idleCloseMs: number;
  private readonly conversations = new Map<string, Conversation>();
  /** Opens in flight: their host has no session id until session.open has replied. */
  private readonly opening = new Set<SessionHost>();
  /**
   * Requests a host is serving, by the id the hub gave them, with the client and the id it used. Two clients may both
   * call a request "r1", so the hub renames each one on the way in and back on the way out.
   */
  private readonly inFlight = new Map<string, { client: Client; requestId: string; asked?: Asked }>();
  /**
   * The last ONCE_METHODS requests, by the id their client gave them, oldest first. Kept by the hub, not beside the
   * conversation, so one closed for idleness while a phone slept still has its answers when the phone is back.
   */
  private readonly asked = new RequestMemory();
  /** This hub's own id, in its ready frame: a page tells by it that `asked` starts empty after a restart. */
  readonly instance = randomUUID();
  private clientCount = 0;
  /** Every attached client, whatever it follows: each is told which conversations run, wait or are unseen. */
  private readonly attached = new Set<Client>();
  /** What the clients were last told of each conversation that runs or waits; one at rest has no entry. */
  private readonly active = new Map<string, Activity>();
  /** The conversations with a reply that no page has shown their owner. */
  private readonly unseen: UnseenReplies;
  /** Set for good once closeAll starts: nothing more is served, since what it began would be cut off unsaved. */
  private stopping = false;
  /** Conversations being saved and closed for idleness; an attach waits for the save before reopening one. */
  private readonly closing = new Map<string, Promise<void>>();
  /** Conversations a delete or a project removal has closed and is still working on: nothing may reopen them yet. */
  private readonly deleting = new Set<string>();
  /** Conversations being reopened from their save, so a second attach waits for the same one. */
  private readonly reopening = new Map<string, Promise<Reopened>>();
  /** Saved conversations an open is resuming, until its host has replied; a second open of one waits, then joins. */
  private readonly resuming = new Map<string, Promise<void>>();
  /** Read-only watchers of every conversation's event frames. They are not clients and are never in `clients`. */
  private readonly observers = new Set<(e: ObservedEvent) => void>();
  /** Who is told that `lists` may answer something else now. */
  private readonly listWatchers = new Set<() => void>();

  /** The voice option as given; resolved into `voiceState` the first time voice is asked about. */
  private readonly voiceOption?: VoiceEngine | false;
  private readonly clipIdleMs?: number;
  private voiceState?: { service: VoiceService } | { off: string };
  /** Passed to every host this hub builds (the tests); undefined means the shared model list. */
  private readonly offeredModels?: HostOptions['offeredModels'];
  private readonly briefing?: HostOptions['briefing'];
  private readonly keyAdvice?: HostOptions['keyAdvice'];
  private readonly mcp?: McpHost;
  private readonly mac?: Parts;
  private readonly assistant: AssistantService;
  private readonly pictures: PicturesService;

  constructor(o: HubOptions) {
    this.config = o.config;
    this.mcp = o.mcp;
    this.mac = o.mac;
    this.assistant = new AssistantService({
      config: o.config,
      keeper: o.keeper,
      isHeard: () => this.attached.size > 0,
      tell: (frame) => {
        for (const client of this.attached) send(client, frame);
      },
    });
    this.pictures = new PicturesService({
      config: o.config,
      pictures: o.pictures,
      isHeard: () => this.operators().length > 0,
      tell: (frame) => {
        for (const client of this.operators()) send(client, frame);
      },
    });
    this.voiceOption = o.voice;
    this.clipIdleMs = o.clipIdleMs;
    this.offeredModels = o.offeredModels;
    this.briefing = o.briefing;
    this.keyAdvice = o.keyAdvice;
    this.roots = o.roots.map(resolvedRoot).filter((r): r is string => r !== undefined);
    this.eventBuffer = o.eventBuffer ?? 5000;
    this.idleCloseMs = o.idleCloseMs ?? IDLE_CLOSE_MS;
    this.unseen = new UnseenReplies({
      waitMs: o.seenWaitMs ?? SEEN_WAIT_MS,
      everyMs: o.marksEveryMs ?? (noSchedulesHere() === undefined ? MARKS_EVERY_MS : undefined),
      changed: (sessionIds) => {
        for (const id of sessionIds) this.tellLive(id);
        this.tellListWatchers();
      },
    });
  }

  /** Connects a client. It is an operator only when the transport says so (`o.operator === true`). */
  attach(out: HubClient, o: HubClientOptions = {}): HubConnection {
    this.clientCount += 1;
    const client: Client = {
      id: this.clientCount,
      out,
      operator: o.operator === true,
      signIn: o.signIn ?? '',
      fresh: o.fresh ?? never,
      following: new Set(),
      detached: false,
      uploads: new StatementUploads(),
    };
    this.attached.add(client);
    // A client that may talk is likely to soon: load the speech model now, so the first sentence isn't slow.
    this.voice()?.warm();
    return {
      handle: (frame) => this.handle(client, frame),
      detach: () => this.detach(client),
    };
  }

  /**
   * Calls `fn` with every event frame of every conversation, followed or not, until the returned function is called.
   * The history a reopened or rebuilt conversation replays is left out: an old turn's end would be told as news.
   * The desktop app's engine uses it for what needs the owner when no window shows a conversation (the Dock badge,
   * notifications, Quit's question). An observer only reads: it is not a client, so it can't act on a conversation and
   * doesn't keep one open, and it gets its own copy of each frame, so it can't change what clients are sent or
   * replayed. It runs inside the conversation's own send, so it must be quick; one that throws misses that frame.
   */
  observe(fn: (e: ObservedEvent) => void): () => void {
    // A wrapper per call, so passing the same function twice makes two subscriptions that end separately.
    const observer = (e: ObservedEvent) => fn(e);
    this.observers.add(observer);
    return () => {
      this.observers.delete(observer);
    };
  }

  /**
   * The conversations that wait for their owner, run, or hold a reply they have not seen, as every page marks them:
   * the open ones in the order they were opened, then the marked ones, newest reply first.
   */
  lists(): ConversationLists {
    const lists: ConversationLists = { waiting: [], running: [], unseen: [] };
    const listed = new Set<string>();
    for (const { host, title } of this.conversations.values()) {
      const info = host.info();
      if (!info || !(info.waiting || info.busy)) continue;
      const { sessionId, cwd } = info;
      listed.add(sessionId);
      lists[info.waiting ? 'waiting' : 'running'].push({ sessionId, title: info.title ?? (title || null), cwd });
    }
    for (const { id, title, cwd } of this.unseen.list())
      if (!listed.has(id)) lists.unseen.push({ sessionId: id, title, cwd });
    return lists;
  }

  /**
   * Calls `fn` whenever what `lists` answers may have changed, until the returned function is called. Like an observer
   * it only reads, runs inside a conversation's own send, and must be quick.
   */
  watchLists(fn: () => void): () => void {
    const watcher = () => fn();
    this.listWatchers.add(watcher);
    return () => {
      this.listWatchers.delete(watcher);
    };
  }

  /** Has every page told that the assistant's rows may have changed: something wrote them past the hub. */
  assistantChanged(): void {
    this.assistant.changed();
  }

  /** The attached clients that are the desktop app's own windows. */
  private operators(): Client[] {
    return [...this.attached].filter((client) => client.operator);
  }

  /**
   * What this hub offers a client in its ready frame, so that it shows no control that cannot work: everything, except
   * `voice` when transcription or speech does not work with its config (see voiceOff), and `pictures` for anyone but an
   * operator, or where none are drawn.
   */
  capabilities(client: Pick<HubClientOptions, 'operator'> = {}): Capability[] {
    const isOffered = (capability: Capability): boolean => {
      if (capability === 'voice') return this.voice() !== undefined;
      if (capability === 'pictures') return client.operator === true && this.pictures.isOffered();
      return true;
    };
    return CAPABILITIES.filter(isOffered);
  }

  /** Why the hub does not offer voice, or undefined when it does. */
  voiceOff(): string | undefined {
    this.voice();
    return this.voiceState && 'off' in this.voiceState ? this.voiceState.off : undefined;
  }

  /** The voice service, resolved once: undefined when voice is off. */
  private voice(): VoiceService | undefined {
    if (!this.voiceState) {
      const resolved =
        this.voiceOption === false
          ? { ok: false as const, why: 'Voice is turned off for this server.' }
          : this.voiceOption
            ? { ok: true as const, engine: this.voiceOption }
            : resolveVoiceEngine(this.config);
      this.voiceState = resolved.ok
        ? { service: new VoiceService(resolved.engine, { idleMs: this.clipIdleMs }) }
        : { off: resolved.why };
    }
    return 'service' in this.voiceState ? this.voiceState.service : undefined;
  }

  /**
   * Interrupt every turn, save every conversation and close them all, then remember what was just said in them (the
   * process is stopping). What the owner had the assistant begin gets a while to end beside that. Pictures are stopped:
   * one can take minutes.
   */
  async closeAll(): Promise<void> {
    this.stopping = true;
    const actsEnded = this.assistant.close();
    this.pictures.close();
    if (this.voiceState && 'service' in this.voiceState) this.voiceState.service.closeAll();
    const all = [...this.conversations.values(), ...[...this.opening].map((host) => ({ host }) as Conversation)];
    this.conversations.clear();
    this.active.clear();
    this.opening.clear();
    for (const c of all) clearTimeout(c.idleTimer);
    await Promise.all(all.map((c) => c.host.closeAll()));
    this.unseen.close();
    this.tellListWatchers();
    // Here and not in the host's closeAll: only a process that is ending has to run these early. After an idle close
    // they keep their own time.
    await flushAllCaptures();
    await actsEnded;
  }

  /** The conversations running now, for session.live and the server's home page. */
  live(): (HostInfo & { clients: number })[] {
    return [...this.conversations.values()].flatMap((c) => {
      const info = c.host.info();
      return info ? [{ ...info, clients: c.clients.size }] : [];
    });
  }

  private async handle(client: Client, frame: RequestFrame): Promise<void> {
    try {
      await this.route(client, frame);
    } catch (e) {
      // A conversation whose saved messages cannot be read (session.attach, session.open with continue): the store's
      // own sentence, alone. It is not opened, and the reply is never the parser's words or "no such conversation".
      if (e instanceof store.DamagedSession) return reply(client, frame.requestId, 'unavailable', e.message);
      reply(client, frame.requestId, 'unavailable', `The server could not finish that: ${messageOf(e)}`);
    }
  }

  private async route(client: Client, frame: RequestFrame): Promise<void> {
    if (this.stopping) return reply(client, frame.requestId, 'unavailable', STOPPING);
    switch (frame.method) {
      case 'session.open':
        return this.open(client, frame as Extract<RequestFrame, { method: 'session.open' }>);
      case 'session.attach':
        return this.attachTo(client, frame as Extract<RequestFrame, { method: 'session.attach' }>);
      case 'session.live': {
        const unseen = this.unseen.read().map((s) => s.id);
        return send(client, {
          kind: 'reply',
          requestId: frame.requestId,
          ok: true,
          result: {
            sessions: this.live(),
            roots: this.roots,
            ...(unseen.length > 0 ? { unseen } : {}),
            notify: { on: this.config.ui.notify, afterSeconds: this.config.ui.notifyAfter },
            ...(this.config.userName.trim() ? { userName: this.config.userName.trim() } : {}),
          } satisfies MethodResult<'session.live'>,
        });
      }
      case 'sessions.seen': {
        // Any client the transport let in may say so, as it may pin or rename: only it knows what its window shows.
        const { sessionId, turnId } = frame.params;
        const conversation = this.conversations.get(sessionId);
        if (!isBefore(turnId, conversation?.replied)) this.unseen.seen(sessionId, conversation?.host.saved().id);
        const result: MethodResult<'sessions.seen'> = { seen: true };
        return send(client, { kind: 'reply', requestId: frame.requestId, ok: true, result });
      }
      case 'command.list': {
        // A conversation's project commands only for a client that follows it; any other id is refused, never home's.
        const { sessionId } = frame.params;
        const cwd =
          sessionId !== undefined && client.following.has(sessionId)
            ? this.conversations.get(sessionId)?.host.info()?.cwd
            : undefined;
        if (sessionId !== undefined && cwd === undefined)
          return reply(client, frame.requestId, 'notFound', 'No open conversation has that session id.');
        return send(client, {
          kind: 'reply',
          requestId: frame.requestId,
          ok: true,
          result: commandList(cwd, client.operator === true),
        });
      }
      case 'request.outcome':
        return this.tellOutcome(client, frame);
    }
    if (isDataRequest(frame) && ONCE_METHODS.has(frame.method))
      return this.replyOnce(client, frame.requestId, () => this.dataOutcome(client, frame));
    if (isDataRequest(frame))
      return send(client, { kind: 'reply', requestId: frame.requestId, ...(await this.dataOutcome(client, frame)) });
    // Speech needs no conversation. Any client attached to the hub may use it, as any may submit a turn: the
    // transport let only a signed-in browser or the app's own window attach, and the channel checks the sign-in
    // before every request. Without the capability it is refused, so it fails closed.
    if (isVoiceRequest(frame)) {
      const voice = this.voice();
      if (!voice)
        return reply(client, frame.requestId, 'unavailable', `This server does not do speech: ${this.voiceOff()}`);
      const served = await voice.serve(client.id, frame);
      if (served.ok)
        return send(client, { kind: 'reply', requestId: frame.requestId, ok: true, result: served.result });
      return reply(client, frame.requestId, served.error.code, served.error.message);
    }
    if (isAssistantRequest(frame)) {
      const work = () => this.assistant.serve(surfaceOf(client), frame);
      if (ONCE_METHODS.has(frame.method)) return this.replyOnce(client, frame.requestId, work);
      return send(client, { kind: 'reply', requestId: frame.requestId, ...(await work()) });
    }
    if (isPicturesRequest(frame)) return this.servePictures(client, frame);
    const sessionId = frame.params.sessionId;
    const conversation = this.conversations.get(sessionId);
    if (!conversation || !client.following.has(sessionId))
      return reply(client, frame.requestId, 'notFound', NOT_FOLLOWED);
    if (frame.method === 'viewer.mesh') return this.sendMesh(client, conversation.host, frame.requestId);
    if (frame.method === 'image.read') {
      const { params } = frame;
      return this.sendImage(client, frame.requestId, () => conversationImage(conversation.host, params));
    }
    if (frame.method === 'turn.interrupt') {
      // Every engine counts its turns from t1, so a Stop for a turn of an earlier one is for none of this one's.
      const { generation } = frame.params;
      if (generation !== undefined && generation !== conversation.generation) {
        const result: MethodResult<'turn.interrupt'> = { interrupted: false };
        return send(client, { kind: 'reply', requestId: frame.requestId, ok: true, result });
      }
    }
    // Only the desktop app's own window may attach, with an @mention, what lies outside the folders quail may use.
    const sender = client.operator ? {} : { mentionRoots: this.roots };
    if (ONCE_METHODS.has(frame.method)) {
      if (this.asked.gaveBack(sessionId, frame.requestId))
        return reply(client, frame.requestId, 'cancelled', GAVE_BACK);
      const asked = this.asked.remember(sessionId, frame.requestId);
      const served = conversation.host.handle(this.renamed(client, frame, asked), sender, client.id);
      await this.asked.serve(asked, served);
    } else await conversation.host.handle(this.renamed(client, frame), sender, client.id);
    if (frame.method === 'session.close') this.dropClosed(sessionId);
  }

  /**
   * Serves a request about the pictures drawn on this Mac. Every one there is or will be comes through here, where any
   * client but the desktop app's own windows is refused first: a page that quail web serves on the owner's Mac may be
   * anyone's who has the cookie.
   */
  private async servePictures(client: Client, frame: PicturesRequest): Promise<void> {
    const { requestId } = frame;
    if (client.operator !== true) return reply(client, requestId, 'untrusted', PICTURES_AT_THE_MAC);
    if (frame.method === 'pictures.read')
      return this.sendImage(client, requestId, () => imageOf(this.pictures.read(frame.params)));
    if (ONCE_METHODS.has(frame.method))
      return this.replyOnce(client, requestId, async () => this.pictures.serve(frame));
    send(client, { kind: 'reply', requestId, ...this.pictures.serve(frame) });
  }

  /** Serves a data method, and tells every page when it changed the saved conversations. */
  private async dataOutcome(client: Client, frame: DataRequest): Promise<RequestOutcome> {
    // The conversations a data method closed stay closed until it has finished (a delete's rows go after its closes).
    const held: string[] = [];
    let changed = false;
    let deleted: string[] = [];
    try {
      const served = await serveData(this.dataContext(client, held), frame);
      changed = served.ok && changesSaved(frame);
      if (changed && frame.method === 'sessions.delete') deleted = frame.params.sessionIds;
      return served;
    } finally {
      for (const id of held) this.deleting.delete(id);
      this.asked.forget(deleted);
      // A conversation closed for a change that was then refused still needs its pages told: they ask for it again.
      if (changed || held.length > 0) this.tellSaved(deleted);
      // A deleted conversation's mark went with it. A list that is read may show one that another process marked.
      if (changed || LISTS.has(frame.method)) this.unseen.read();
    }
  }

  /**
   * Serves a request of ONCE_METHODS that is for no conversation (a data method, the assistant's or the pictures'), and
   * keeps its reply for the page that asked, by its sign-in and the id of its request: only the reply says what was
   * undone or added, or has the messages that waited in a deleted conversation, and the page may have lost it with its
   * connection. Another delete of the same conversation is another request, and is never answered with these. The
   * messages are let go after a minute, and the reply then says that they are. One that comes again under its id gets
   * the first one's reply, and nothing is done for it.
   */
  private async replyOnce(client: Client, requestId: string, work: () => Promise<RequestOutcome>): Promise<void> {
    const place = madeUnder(client);
    if (this.asked.gaveBack(place, requestId)) return reply(client, requestId, 'cancelled', GAVE_BACK);
    const earlier = this.asked.known(place, requestId);
    if (earlier) {
      await earlier.served;
      if (earlier.reply) send(client, { kind: 'reply', requestId, ...earlier.reply });
      return;
    }
    const asked = this.asked.remember(place, requestId);
    const served = work().then((outcome) => {
      this.asked.answered(asked, outcome);
      if (outcome.ok && outcome.result.waited) {
        const { waited: _, ...rest } = outcome.result;
        const forget = () => this.asked.answered(asked, { ok: true, result: { ...rest, waitedGone: true } });
        // The engine may quit meanwhile.
        setTimeout(forget, DELETED_KEPT_MS).unref();
      }
      send(client, { kind: 'reply', requestId, ...outcome });
    });
    await this.asked.serve(asked, served);
  }

  /**
   * Answers request.outcome for a client that follows the conversation, or that asks about a data method of its own
   * sign-in: the reply to that earlier request, waiting for it when the engine is still at work on it. One about
   * another conversation, or one that another browser made, is as unknown as one that never came.
   */
  private async tellOutcome(
    client: Client,
    frame: Extract<RequestFrame, { method: 'request.outcome' }>,
  ): Promise<void> {
    const { sessionId, asked } = frame.params;
    if (sessionId !== undefined && !(this.conversations.has(sessionId) && client.following.has(sessionId)))
      return reply(client, frame.requestId, 'notFound', NOT_FOLLOWED);
    const place = sessionId ?? madeUnder(client);
    const waiting = (): RequestOutcome | undefined => {
      const result = sessionId === undefined ? undefined : this.conversations.get(sessionId)?.host.waitsFor(asked);
      return result && { ok: true, result };
    };
    const result: MethodResult<'request.outcome'> = { reply: await this.asked.outcome(place, asked, waiting) };
    send(client, { kind: 'reply', requestId: frame.requestId, ok: true, result });
  }

  /**
   * Answers viewer.mesh for a client that follows the conversation: the reply, then the part as one binary message to
   * that client alone, in that order, so the client knows the meshId and size before the bytes arrive.
   */
  private sendMesh(client: Client, host: SessionHost, requestId: string): void {
    const canTake = client.out.sendBinary !== undefined && client.out.maxBinaryBytes !== undefined;
    const mesh = host.viewerMesh(canTake ? client.out.maxBinaryBytes : undefined);
    if (!mesh.ok) {
      reply(client, requestId, mesh.error.code, mesh.error.message);
      return;
    }
    const result: MethodResult<'viewer.mesh'> = { meshId: mesh.meshId, bytes: mesh.bytes.byteLength };
    send(client, { kind: 'reply', requestId, ok: true, result });
    try {
      client.out.sendBinary?.(mesh.bytes);
    } catch {
      // As with send: a client that can't take it has gone, and its socket's close detaches it.
    }
  }

  /**
   * Answers image.read and pictures.read with the picture that `find` gives, as sendMesh does: the reply, then the
   * picture as one binary message to that client alone.
   */
  private sendImage(client: Client, requestId: string, find: () => ImageRead): void {
    const image = imageFor(client, find);
    if (!image.ok) {
      reply(client, requestId, image.error.code, image.error.message);
      return;
    }
    const result: MethodResult<'image.read' | 'pictures.read'> = {
      imageId: createHash('sha256').update(image.bytes).digest('hex').slice(0, 32),
      bytes: image.bytes.byteLength,
      mime: image.mime,
    };
    send(client, { kind: 'reply', requestId, ok: true, result });
    try {
      client.out.sendBinary?.(image.bytes);
    } catch {
      // As with send: a client that can't take it has gone, and its socket's close detaches it.
    }
  }

  /** What a data method may see: only the conversations this client follows, and whether any one is running. */
  private dataContext(client: Client, held: string[]): DataContext {
    return {
      config: this.config,
      cwdOf: (sessionId) =>
        client.following.has(sessionId) ? this.conversations.get(sessionId)?.host.info()?.cwd : undefined,
      isLive: (sessionId) => this.conversations.has(sessionId),
      renameLive: (sessionId, title) => this.conversations.get(sessionId)?.host.rename(sessionId, title) ?? false,
      working: () => this.hosts().some((host) => !host.idle()),
      closeIdle: (sessionId) => this.closeIdle(sessionId, held, { isDeleting: true }),
      closeIdleIn: (folder) => this.closeIdleIn(folder, held),
      liveCwds: () => this.live().map((c) => c.cwd),
      usableFolder: (folder) => {
        const { real, missing, outside } = this.folderProblems(folder);
        return missing || outside ? undefined : real;
      },
      searching: () => {
        client.search?.abort();
        client.search = new AbortController();
        return client.search.signal;
      },
      operator: client.operator,
      surface: () => surfaceOf(client),
      hasAssistant: this.assistant.isHere(),
      mcp: this.mcp,
      mac: this.mac,
      uploads: client.uploads,
      modelInUse: () => this.modelInUse(client),
      applySetting: (key) => this.applySetting(key),
      applySwitches: async () => this.mcp?.applySwitches(() => this.toolsInUse()),
    };
  }

  /**
   * The model on this machine that a conversation holds in memory: the one opened last by this client, else any. A
   * hosted one takes no memory here, so it is passed over.
   */
  private modelInUse(client: Client): string | undefined {
    const live = this.live();
    const own = [...client.following].reverse().flatMap((id) => live.find((c) => c.sessionId === id) ?? []);
    return [...own, ...live].map((c) => c.model).find((model) => runsHere(this.config.host, model));
  }

  /** The tools of every open conversation, and of those opening: the MCP servers behind them must go on running. */
  private toolsInUse(): ToolDef[] {
    return this.hosts().flatMap((host) => host.tools());
  }

  /** Takes a conversation that is closing out of the running ones, and lets go of the servers only it still used. */
  private unregister(sessionId: string, conversation: Conversation): void {
    this.conversations.delete(sessionId);
    this.tellActivity(conversation);
    this.stopUnusedServers();
  }

  /** Stops the MCP servers that are switched off and that no open conversation has tools of any more. */
  private stopUnusedServers(): void {
    this.mcp?.stopUnused(this.toolsInUse());
  }

  /** The hosts of the open conversations, and of those opening. */
  private hosts(): SessionHost[] {
    return [...[...this.conversations.values()].map((c) => c.host), ...this.opening];
  }

  /** Gives every open conversation, and the assistant, a setting that was just changed; what the change does not reach, each thing once. */
  private applySetting(key: string): string | undefined {
    this.assistant.settingSaved(key);
    const notes = this.hosts().flatMap((host) => host.applySetting(key) ?? []);
    return [...new Set(notes)].join(' ') || undefined;
  }

  private async open(client: Client, frame: Extract<RequestFrame, { method: 'session.open' }>): Promise<void> {
    const refusal = this.folderRefusal(frame.params.cwd);
    if (refusal) return reply(client, frame.requestId, 'untrusted', refusal);
    // The MCP tools are part of the prefix the session freezes: it must not be built before the servers are up.
    await this.mcp?.ready;
    // Resuming or continuing a conversation that is running joins it: a second engine on one session would overwrite
    // its save.
    const resume = this.sessionToResume(frame.params);
    if (resume && this.deleting.has(resume)) return reply(client, frame.requestId, 'busy', DELETING);
    // Another open is resuming the same saved conversation and its host has not replied yet (it may be waiting on
    // the model list): wait for it, then join what it opened. Opening alongside it would start a second engine.
    while (resume && this.resuming.has(resume)) await this.resuming.get(resume);
    if (resume && (this.conversations.has(resume) || this.reopening.has(resume))) {
      return this.attachTo(client, {
        kind: 'request',
        requestId: frame.requestId,
        method: 'session.attach',
        params: { sessionId: resume, afterSeq: 0 },
      });
    }
    // It may have started to stop while this waited.
    if (this.stopping) return reply(client, frame.requestId, 'unavailable', STOPPING);
    const host = this.newHost(client);
    this.opening.add(host);
    // The session continue found goes on as resume, so the host opens the very one this checked was not running.
    const params = resume ? { ...frame.params, resume } : frame.params;
    const handled = host.handle(this.renamed(client, { ...frame, params }));
    if (resume) this.resuming.set(resume, handled);
    try {
      await handled;
    } finally {
      this.opening.delete(host);
      if (resume) this.resuming.delete(resume);
    }
  }

  /**
   * The saved session an open names, by its whole id: the one its resume id stands for, or with continue the
   * folder's latest one. The hub keeps its running conversations by whole id, so the start of an id is resolved
   * here, before anything is looked up by it. Left as it came, it matched no running conversation, a second engine
   * was started for one that was running, and the first engine's clients stopped hearing from it. An id that
   * stands for no saved session is passed on for the host to refuse. The continue lookup uses the folder exactly as
   * the client sent it, as the host's own does, so both find the same session.
   */
  private sessionToResume(params: Extract<RequestFrame, { method: 'session.open' }>['params']): string | undefined {
    if (params.resume !== undefined) return store.sessionIdFor(params.resume) ?? params.resume;
    if (!params.continue) return undefined;
    return store.latestSession(params.mode, params.cwd)?.id;
  }

  /**
   * The request under a name unique in the hub; the host's reply to it goes back to this client under its own id, and
   * is kept in `asked` when given.
   */
  private renamed<F extends RequestFrame>(client: Client, frame: F, asked?: Asked): F {
    const requestId = `c${client.id}/${frame.requestId}`;
    this.inFlight.set(requestId, { client, requestId: frame.requestId, ...(asked ? { asked } : {}) });
    return { ...frame, requestId };
  }

  /**
   * Builds a host whose frames go through the hub. The conversation is registered when session.open replies with
   * its id; the frames a resumed open sends after that reply then reach the opener through the fan-out.
   */
  private newHost(opener: Client, ready?: Session): SessionHost {
    let conversation: Conversation | undefined;
    const host = new SessionHost({
      config: this.config,
      ...(this.offeredModels ? { offeredModels: this.offeredModels } : {}),
      ...(this.briefing ? { briefing: this.briefing } : {}),
      ...(this.keyAdvice ? { keyAdvice: this.keyAdvice } : {}),
      viewers: () => [...(conversation?.clients ?? [])].map((c) => c.id),
      clientsId: (requestId) => this.inFlight.get(requestId)?.requestId,
      surfaceOf: (requestId) => {
        const client = this.inFlight.get(requestId)?.client;
        return client && surfaceOf(client);
      },
      toolsReplaced: () => this.stopUnusedServers(),
      openCopy: (copy, said) => this.openCopy(copy, said),
      ready,
      send: (frame, o) => {
        if (frame.kind === 'reply') {
          if (!conversation && frame.ok && typeof frame.result.sessionId === 'string') {
            const sessionId = frame.result.sessionId;
            conversation = {
              id: sessionId,
              host,
              clients: new Set(opener.detached ? [] : [opener]),
              buffer: [],
              keptFrom: host.currentSeq() + 1,
              generation: randomUUID(),
            };
            this.conversations.set(sessionId, conversation);
            if (opener.detached) this.scheduleIdleClose(sessionId, conversation);
            else opener.following.add(sessionId);
          }
          return this.routeReply(frame);
        }
        if (conversation) this.fanOut(conversation, frame, o?.replayed);
      },
      sendEffect: (frame, requestId) => this.sendToRequester(requestId, frame),
      leftBehind: (requestId) => {
        const asked = this.inFlight.get(requestId);
        return asked?.client.detached ? asked.requestId : undefined;
      },
    });
    return host;
  }

  /**
   * Sends an effect (clipboard, saved file, page change) to the one client whose request ran the command, and keeps
   * it nowhere: not in the replay buffer, so a reload, a reconnect or a second device never carries it out again, and
   * not to the observers. A request nobody is waiting on any more (its client left) drops it: fails closed. The page
   * is then told what to do instead (Asked.toldIfLost).
   */
  private sendToRequester(requestId: string, frame: Frame): void {
    const target = this.inFlight.get(requestId);
    const did = frame.kind === 'event' ? frame.controller : undefined;
    if (target?.asked && did?.kind === 'client.effect') target.asked.toldIfLost = whenLost(did);
    if (target) send(target.client, frame);
  }

  private routeReply(frame: Extract<Frame, { kind: 'reply' }>): void {
    const target = this.inFlight.get(frame.requestId);
    if (!target) return;
    this.inFlight.delete(frame.requestId);
    if (target.asked)
      this.asked.answered(
        target.asked,
        frame.ok ? { ok: true, result: frame.result } : { ok: false, error: frame.error },
      );
    // The client keeps the generation beside its seq, so a later attach can tell an engine it followed from another.
    const sessionId = frame.ok ? frame.result.sessionId : undefined;
    const generation = typeof sessionId === 'string' ? this.conversations.get(sessionId)?.generation : undefined;
    const told = frame.ok && generation !== undefined ? { ...frame, result: { ...frame.result, generation } } : frame;
    send(target.client, { ...told, requestId: target.requestId } as Frame);
  }

  private async attachTo(client: Client, frame: Extract<RequestFrame, { method: 'session.attach' }>): Promise<void> {
    const { sessionId, afterSeq, generation } = frame.params;
    await this.closing.get(sessionId);
    if (this.deleting.has(sessionId)) return reply(client, frame.requestId, 'busy', DELETING);
    let conversation = this.conversations.get(sessionId);
    let reopened = false;
    if (!conversation) {
      // Two tabs reattaching at once after a restart share one reopen, so one engine serves the conversation.
      const pending = this.reopening.get(sessionId);
      const outcome = await (pending ?? this.reopenOnce(sessionId));
      reopened = !pending && 'conversation' in outcome;
      if ('refusal' in outcome) return reply(client, frame.requestId, outcome.refusal.code, outcome.refusal.message);
      conversation = outcome.conversation;
    }
    // The client dropped while this waited: adding it would count a viewer that is not there and keep the conversation
    // open for ever. One nobody else follows closes when idle, as after any last detach.
    if (client.detached) {
      if (conversation.clients.size === 0) this.scheduleIdleClose(sessionId, conversation);
      return;
    }
    // The terminal may have gone on with it meanwhile. A page that has seen nothing of it yet is opening it afresh.
    conversation.host.catchUp({ reopened: afterSeq === 0 });
    const snapshot = conversation.host.snapshotResult() ?? {};
    const missed = conversation.buffer.filter((f) => f.seq > afterSeq);
    const oldest = conversation.keptFrom;
    // The client has every frame it needs when the buffer still starts at or before the first one it missed.
    // A client ahead of the host followed an earlier engine (a restart or an idle close renumbered from 1): its seqs
    // mean nothing here, so it starts again from the saved conversation.
    // A seq means something only against the engine it was counted by. A client that names none is reset unless it
    // has seen nothing (afterSeq 0): failing closed costs a replay, never a wrong transcript.
    const otherEngine = generation === undefined ? afterSeq > 0 : generation !== conversation.generation;
    const reset = reopened || otherEngine || afterSeq + 1 < oldest || afterSeq > conversation.host.currentSeq();
    conversation.clients.add(client);
    client.following.add(sessionId);
    clearTimeout(conversation.idleTimer);
    conversation.idleTimer = undefined;
    send(client, {
      kind: 'reply',
      requestId: frame.requestId,
      ok: true,
      result: {
        ...snapshot,
        ...(reset ? { reset: true } : {}),
        generation: conversation.generation,
      } satisfies MethodResult<'session.attach'>,
    });
    // A reopened conversation's buffer holds its whole replay from seq 1. Otherwise a client that missed more than
    // the buffer gets the saved conversation instead; a turn still streaming shows the rest of its text as it comes.
    const frames = reopened ? conversation.buffer : reset ? conversation.host.replayForReset() : missed;
    for (const f of frames) send(client, f);
  }

  /** reopen, noted while it runs: whoever comes for the conversation meanwhile waits for the one engine it gets. */
  private async reopenOnce(sessionId: string, copy?: Copied): Promise<Reopened> {
    const opening = this.reopen(sessionId, copy);
    this.reopening.set(sessionId, opening);
    try {
      return await opening;
    } finally {
      this.reopening.delete(sessionId);
    }
  }

  /**
   * Opens the copy /fork made beside its original, for the page that asked to attach to (HostOptions.openCopy). It is
   * let in as any saved conversation is, so its folder is checked again. The original and its clients are not touched,
   * and hear only what every page does: that there is a conversation more. One nobody comes to closes when idle.
   */
  private async openCopy(session: Session, said: string): Promise<string | undefined> {
    const outcome = await this.reopenOnce(session.id, { session, said });
    this.tellSaved([]);
    if ('refusal' in outcome) return outcome.refusal.message;
    const { conversation } = outcome;
    if (conversation.clients.size === 0) this.scheduleIdleClose(session.id, conversation);
    return undefined;
  }

  /**
   * Opens a saved conversation that isn't running (the server restarted, or it was closed for being idle), so a
   * link to it still works. Its folder must still be inside the roots. The id must be whole: a prefix would open a
   * conversation under another id than the one the client follows. Throws the store's DamagedSession for a
   * conversation whose saved messages cannot be read, before any engine is made for it. When its folder can't be used
   * or the engine itself refuses to open it, that is the answer, never as `notFound`: "no conversation has that id"
   * would be false, would send the owner looking for a wrong link, and tells a page it was deleted. A `copy` just made
   * of another conversation has its session already.
   */
  private async reopen(sessionId: string, copy?: Copied): Promise<Reopened> {
    const saved = store.loadSessionById(sessionId);
    if (!saved) return NO_SUCH_CONVERSATION;
    const folder = this.savedFolderRefusal(sessionId, saved.cwd);
    if (folder) return { refusal: folder };
    await this.mcp?.ready;
    if (this.stopping) return { refusal: { code: 'unavailable', message: STOPPING } };
    // Nobody is watching yet: the client that asked attaches once this returns, and gets the replay then. Only the
    // engine's reply to the open is kept, in case it is a refusal.
    let refusal: Refusal | undefined;
    const keepRefusal = (frame: Frame) => {
      if (frame.kind !== 'reply' || frame.ok) return;
      const { code, message } = frame.error;
      refusal = { code: code === 'notFound' ? 'unavailable' : code, message };
    };
    const nobody: Client = {
      id: 0,
      out: { send: keepRefusal },
      operator: false,
      signIn: '',
      fresh: never,
      following: new Set(),
      detached: false,
      uploads: new StatementUploads(),
    };
    const host = this.newHost(nobody, copy?.session);
    this.opening.add(host);
    try {
      await host.handle(
        this.renamed(nobody, {
          kind: 'request',
          requestId: `reopen-${sessionId}`,
          method: 'session.open',
          params: { cwd: saved.cwd, resume: sessionId },
        }),
      );
    } finally {
      this.opening.delete(host);
    }
    const conversation = this.conversations.get(sessionId);
    if (!conversation) return refusal ? { refusal } : NO_SUCH_CONVERSATION;
    conversation.clients.clear();
    host.notice(copy?.said ?? 'This conversation was reopened from its last save.');
    return { conversation };
  }

  /**
   * Sends a host's event frame to every client following its conversation, keeps it for reconnects (unless it is
   * NOT_REPLAYED), and shows it to the observers unless it is `replayed` history.
   */
  private fanOut(conversation: Conversation, frame: Frame, replayed = false): void {
    if (frame.kind !== 'event') return;
    if (!NOT_REPLAYED.has(frame.controller?.kind ?? '')) {
      conversation.buffer.push(frame);
      if (conversation.buffer.length > this.eventBuffer) {
        const dropped = conversation.buffer.shift();
        if (dropped) conversation.keptFrom = dropped.seq + 1;
      }
    }
    for (const client of conversation.clients) send(client, frame);
    if (!replayed) this.tellObservers(conversation, frame);
    this.tellActivity(conversation);
    if (frame.controller?.kind === 'status.changed') {
      conversation.title = frame.controller.title ?? conversation.title;
      this.tellListWatchers();
    }
    if (!replayed) this.noteEnded(conversation, frame);
  }

  /**
   * Marks a conversation whose turn ended until a page shows it: its reply, or why it failed. Not one its owner
   * stopped, who was there, nor one that ended for a message, whose turn goes on with the work. One that the engine
   * cut off as it stops ends the same way as a stopped one, but its owner pressed no Stop.
   */
  private noteEnded(conversation: Conversation, frame: EventFrame): void {
    const ended = frame.controller;
    if (ended?.kind !== 'turn.ended' || ended.goesOn) return;
    if (ended.outcome === 'interrupted' && !this.stopping) return;
    conversation.replied = ended.turnId;
    this.unseen.ended(conversation.id, conversation.host.saved().uid, conversation.clients.size > 0);
  }

  /**
   * Tells every attached client when a conversation starts or stops running or waiting for its owner, so a list marks
   * the ones no window shows. One the hub no longer runs, or whose host has closed it, is at rest.
   */
  private tellActivity(conversation: Conversation): void {
    const { id } = conversation;
    const current = this.conversations.get(id);
    // A new engine took the id over while this one was closing: its own frames speak for it.
    if (current && current !== conversation) return;
    const info = current?.host.info();
    const now: Activity = { running: info?.busy ?? false, waiting: info?.waiting ?? false };
    const told = this.active.get(id) ?? AT_REST;
    if (now.running === told.running && now.waiting === told.waiting) return;
    if (now.running || now.waiting) this.active.set(id, now);
    else this.active.delete(id);
    this.tellLive(id);
    this.tellListWatchers();
  }

  /**
   * Tells every attached client what a conversation is marked with now. Any client may ask session.live for the same
   * facts and more; this says three booleans and nothing of the conversation.
   */
  private tellLive(sessionId: string): void {
    const activity = this.active.get(sessionId) ?? AT_REST;
    const unseen = this.unseen.has(sessionId) ? { unseen: true as const } : {};
    for (const client of this.attached) send(client, { kind: 'live', sessionId, ...activity, ...unseen });
  }

  private tellListWatchers(): void {
    for (const watcher of this.listWatchers) {
      try {
        watcher();
      } catch {
        // As for an observer: one that fails misses this, and nothing else does.
      }
    }
  }

  /** Tells every attached client that the saved conversations changed, and which are gone, so each list reads again. */
  private tellSaved(deleted: string[]): void {
    for (const client of this.attached) send(client, { kind: 'saved', deleted });
  }

  /**
   * Gives each observer its own copy of an event frame, with the conversation's folder. A frame from a host that no
   * longer knows its folder is not reported: what can't be attributed to a folder is refused, not guessed.
   */
  private tellObservers(conversation: Conversation, frame: EventFrame): void {
    if (this.observers.size === 0) return;
    const cwd = conversation.host.info()?.cwd;
    if (cwd === undefined) return;
    for (const observer of this.observers) {
      try {
        observer({ sessionId: frame.sessionId, cwd, frame: structuredClone(frame) });
      } catch {
        // A failing observer misses this frame; the conversation, its clients and the other observers carry on.
      }
    }
  }

  private detach(client: Client): void {
    client.detached = true;
    this.attached.delete(client);
    // Its clips' audio is removed and its pending speech stopped; nobody else may finish them.
    if (this.voiceState && 'service' in this.voiceState) this.voiceState.service.dropClient(client.id);
    for (const sessionId of client.following) {
      const conversation = this.conversations.get(sessionId);
      if (!conversation) continue;
      conversation.clients.delete(client);
      if (conversation.clients.size === 0) this.scheduleIdleClose(sessionId, conversation);
    }
    client.following.clear();
    client.uploads.clear();
  }

  /** A conversation nobody watches is saved and closed after a while; a running turn keeps it open until it ends. */
  private scheduleIdleClose(sessionId: string, conversation: Conversation): void {
    clearTimeout(conversation.idleTimer);
    conversation.idleTimer = setTimeout(() => {
      if (conversation.clients.size > 0) return;
      if (conversation.host.info()?.busy) return this.scheduleIdleClose(sessionId, conversation);
      this.unregister(sessionId, conversation);
      const closed = conversation.host.closeAll().finally(() => this.closing.delete(sessionId));
      this.closing.set(sessionId, closed);
    }, this.idleCloseMs);
    conversation.idleTimer.unref();
  }

  /**
   * Closes a conversation nobody is working in, as the page's Close would: saved, its clients told, forgotten.
   * False when it is running a turn, a command or waiting for an approval, which stays open. The check and the
   * removal from `conversations` happen with no await between, so a turn.submit from another page cannot slip in
   * while the save is written (it would be refused as no open conversation), and `deleting` keeps an attach from
   * reopening it before the caller is done with it.
   */
  private async closeIdle(sessionId: string, held: string[], o: { isDeleting?: boolean } = {}): Promise<boolean> {
    // One the idle timer is already closing saves itself; wait, or its save would bring back a deleted row.
    await this.closing.get(sessionId);
    const conversation = this.conversations.get(sessionId);
    if (!conversation) return true;
    if (!conversation.host.idle()) return false;
    this.deleting.add(sessionId);
    held.push(sessionId);
    clearTimeout(conversation.idleTimer);
    this.unregister(sessionId, conversation);
    // Closing reads what no capture has read yet (flushCapture), and the owner is throwing these words away.
    if (o.isDeleting) cancelCapture(sessionId);
    const closed = conversation.host.closeIfIdle().then(() => undefined);
    this.closing.set(
      sessionId,
      closed.catch(() => {}).finally(() => this.closing.delete(sessionId)),
    );
    await closed;
    for (const client of conversation.clients) client.following.delete(sessionId);
    return true;
  }

  /** Closes every idle conversation whose folder is inside `folder`, so the folder can be removed. */
  private async closeIdleIn(folder: string, held: string[]): Promise<void> {
    const inside = this.live().filter((c) => isInside(folder, c.cwd));
    await Promise.all(inside.map((c) => this.closeIdle(c.sessionId, held)));
  }

  private dropClosed(sessionId: string): void {
    const conversation = this.conversations.get(sessionId);
    if (!conversation || conversation.host.info() !== undefined) return;
    clearTimeout(conversation.idleTimer);
    this.unregister(sessionId, conversation);
    for (const client of conversation.clients) client.following.delete(sessionId);
  }

  /**
   * What keeps a folder from hosting a conversation: it is gone, or it is not one quail may use, or both. A path that
   * can't be resolved is both. `real` is the path that was judged, with its symlinks followed when it is there.
   */
  private folderProblems(cwd: string): { real: string; missing: boolean; outside: boolean } {
    let real = cwd;
    let missing = false;
    try {
      real = realpathSync(cwd);
    } catch {
      missing = true;
    }
    return { real, missing, outside: !this.roots.some((root) => isInside(root, real)) };
  }

  /** Why a new conversation may not open in a folder, or undefined when it may. */
  private folderRefusal(cwd: string): string | undefined {
    const { missing, outside } = this.folderProblems(cwd);
    if (missing) return `The folder ${cwd} does not exist. Choose an existing folder.`;
    if (outside) return `${cwd} is ${this.outsideRoots()}. Choose a folder inside one.`;
    return undefined;
  }

  /**
   * Why a saved conversation may not reopen in the folder it works in, or undefined when it may. It can't choose
   * another. Naming the folder tells a client nothing new: sessions.list sends each conversation's.
   */
  private savedFolderRefusal(sessionId: string, cwd: string): Refusal | undefined {
    const { missing, outside } = this.folderProblems(cwd);
    if (!missing && !outside) return undefined;
    if (outside) {
      const which = missing ? `no longer there, and is ${this.outsideRoots()}` : this.outsideRoots();
      const first = missing ? 'put the folder back, then run' : 'run';
      return {
        code: 'untrusted',
        // quail works in the folder it is started in, whichever conversation it resumes.
        message: `This conversation works in ${cwd}, which is ${which}. To go on with it, ${first} this in a terminal: cd ${singleQuoted(cwd)} && quail --resume ${sessionId.slice(0, 8)}`,
      };
    }
    const project = removedProject(cwd);
    return {
      code: 'unavailable',
      message: project
        ? `This conversation works in the project ${project}, which was removed. Add the project again under the same name, then try again.`
        : `This conversation works in ${cwd}, which is no longer there. Put the folder back, or add the project again under the same name, then try again.`,
    };
  }

  private outsideRoots(): string {
    return `outside the folders quail may use here (${this.roots.join(', ')})`;
  }
}

/** The data methods whose answers list saved conversations, which a page shows with their marks. */
const LISTS: ReadonlySet<string> = new Set(['sessions.list', 'projects.glance']);

/** Said to every request once the hub is closing for good. */
const STOPPING = 'Quail is stopping. Try again once it is running again.';
/** Said to a page that opens or attaches a conversation while a delete is closing it. */
const DELETING = 'That conversation is being deleted. Try again in a moment.';
const NOT_FOLLOWED = 'This conversation is not open in quail now. Open it again, then try again.';
const PICTURES_AT_THE_MAC = 'Pictures are drawn in the Quail app or the terminal, on the Mac.';
const GAVE_BACK = 'That request came after its client was told it had not.';

/** Why a request was refused, as a reply carries it. */
type Refusal = { code: ErrorCode; message: string };

/** What reopening a saved conversation came to: the running conversation, or why there is none. */
type Reopened = { conversation: Conversation } | { refusal: Refusal };

/** The copy /fork made of a conversation: the session that goes on in it, and what is said at its end. */
interface Copied {
  session: Session;
  said: string;
}

/** The answer for an id no saved conversation has. */
const NO_SUCH_CONVERSATION: Reopened = {
  refusal: { code: 'notFound', message: 'No conversation has that session id. Check the link.' },
};

const IMAGE_NOT_FOUND = 'Image not found';
const NOT_ITS_IMAGE = 'That file is not one of this conversation’s images.';
const NOT_AN_IMAGE = 'That file is not a png, jpeg, webp or gif image.';
const IMAGE_TOO_BIG = 'That picture is over 20 MB, the most quail serves.';

type ImageWanted = Extract<RequestFrame, { method: 'image.read' }>['params'];
type ImageRead = { ok: true; bytes: Buffer; mime: ShownImage['mime'] } | { ok: false; error: Refusal };

const refuseImage = (code: ErrorCode, message: string): ImageRead => ({ ok: false, error: { code, message } });

/** The picture that `find` gives, or why this client can't have it: it takes no binary, or the picture is too big. */
function imageFor(client: Client, find: () => ImageRead): ImageRead {
  const maxBytes = client.out.sendBinary ? client.out.maxBinaryBytes : undefined;
  if (maxBytes === undefined)
    return refuseImage(
      'unavailable',
      "This client can't take pictures. Open the conversation in the Quail app or quail web.",
    );
  const image = find();
  if (image.ok && image.bytes.byteLength > maxBytes)
    return refuseImage('tooLarge', 'That picture is too big to send over this connection.');
  return image;
}

/**
 * The picture that image.read asks a conversation for. Only one below its own `.quail/images` is served
 * (readToolImage), so a page can't use this to read any other file the engine can. An image named by `sent` comes from
 * the conversation's own messages, never from a file.
 */
function conversationImage(host: SessionHost, wanted: ImageWanted): ImageRead {
  const cwd = host.info()?.cwd;
  if (cwd === undefined) return refuseImage('notFound', 'No conversation is open.');
  return 'sent' in wanted ? imageOf(host.sentImage(wanted.sent)) : readToolImage(cwd, wanted.path);
}

/** Bytes that quail keeps as a picture; its kind is read from them, as for a tool's picture. */
function imageOf(bytes: Buffer | undefined): ImageRead {
  if (!bytes) return refuseImage('notFound', IMAGE_NOT_FOUND);
  const mime = imageMime(bytes);
  return mime ? { ok: true, bytes, mime } : refuseImage('invalid', NOT_AN_IMAGE);
}

/**
 * A picture a tool saved for the owner, read for image.read: the file at `path`, only when it is a regular file
 * directly in `<cwd>/.quail/images` (saveToolImage never makes subfolders) once symlinks are followed, at most
 * MAX_TOOL_IMAGE_BYTES, and a png, jpeg, webp or gif by its bytes (never its name). Fails closed: a folder or path
 * that can't be resolved, an images folder reached through a symlink, a file that is a symlink out of it, and a file
 * swapped for another between the check and the read are refusals. A missing file (or images folder) is
 * `Image not found`, which a page shows in the picture's place.
 */
function readToolImage(cwd: string, path: string): ImageRead {
  const root = imageRoot(cwd);
  if (typeof root !== 'string') return { ok: false, error: root };
  if (!isAbsolute(path)) return refuseImage('invalid', NOT_ITS_IMAGE);
  const target = realTarget(resolve(path));
  // Directly in the folder: O_NOFOLLOW guards only the last name, so a subfolder could be swapped for a symlink.
  if (target === undefined || dirname(target) !== root) return refuseImage('untrusted', NOT_ITS_IMAGE);
  let fd: number;
  try {
    // O_NOFOLLOW: a symlink put in the file's place since realTarget looked is refused, not followed. O_NONBLOCK: a
    // FIFO opens at once (and is then refused as not a file) instead of hanging the hub.
    fd = openSync(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (e) {
    return errnoOf(e) === 'ENOENT' ? refuseImage('notFound', IMAGE_NOT_FOUND) : refuseImage('untrusted', NOT_ITS_IMAGE);
  }
  try {
    const info = fstatSync(fd);
    if (!isSameFile(info, lstatSync(target))) return refuseImage('untrusted', NOT_ITS_IMAGE);
    if (!info.isFile()) return refuseImage('invalid', NOT_AN_IMAGE);
    if (info.size > MAX_TOOL_IMAGE_BYTES) return refuseImage('tooLarge', IMAGE_TOO_BIG);
    const bytes = readFileSync(fd);
    // readFileSync stops at the size fstat gave, except for a file that was empty then: it reads that one to its end.
    if (bytes.byteLength > MAX_TOOL_IMAGE_BYTES) return refuseImage('tooLarge', IMAGE_TOO_BIG);
    const mime = imageMime(bytes);
    return mime ? { ok: true, bytes, mime } : refuseImage('invalid', NOT_AN_IMAGE);
  } catch {
    return refuseImage('untrusted', NOT_ITS_IMAGE);
  } finally {
    closeSync(fd);
  }
}

/**
 * True when the file open on a descriptor is the one now at the checked path, and that path is no symlink: a parent
 * folder swapped for a symlink between the check and the open would have opened some other file.
 */
const isSameFile = (opened: Stats, atPath: Stats) =>
  !atPath.isSymbolicLink() && opened.dev === atPath.dev && opened.ino === atPath.ino;

/**
 * The real path of `<cwd>/.quail/images`, when it is a real folder at exactly that place: neither `.quail` nor
 * `images` may be a symlink, so it can't stand for the conversation's folder, an ancestor of it or any other folder
 * whose pictures it would then serve. Otherwise why no picture can be served from it.
 */
function imageRoot(cwd: string): string | Refusal {
  try {
    const folder = realpathSync.native(cwd);
    const expected = join(folder, TOOL_IMAGE_DIR);
    if (lstatSync(join(folder, '.quail')).isSymbolicLink() || lstatSync(expected).isSymbolicLink())
      return { code: 'untrusted', message: NOT_ITS_IMAGE };
    const root = realpathSync.native(expected);
    if (root === expected && root !== folder && statSync(root).isDirectory()) return root;
    return { code: 'untrusted', message: NOT_ITS_IMAGE };
  } catch (e) {
    if (errnoOf(e) === 'ENOENT') return { code: 'notFound', message: IMAGE_NOT_FOUND };
    return { code: 'untrusted', message: NOT_ITS_IMAGE };
  }
}

const errnoOf = (e: unknown) => (e as NodeJS.ErrnoException | undefined)?.code;

function resolvedRoot(root: string): string | undefined {
  try {
    return realpathSync(root);
  } catch {
    return undefined;
  }
}

function send(client: Client, frame: Frame): void {
  try {
    client.out.send(frame);
  } catch {
    // A client that can't take a frame has gone; its socket's close detaches it.
  }
}

function reply(client: Client, requestId: string, code: ErrorCode, message: string): void {
  send(client, { kind: 'reply', requestId, ok: false, error: { code, message } });
}

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
