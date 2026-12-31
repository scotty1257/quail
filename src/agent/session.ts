import { randomUUID } from 'node:crypto';
import type { Message, Tool, ToolCall } from 'ollama';
import { connectAdvice, installHeavyAdvice } from '../advice';
import { hasInputBlock, typedWords } from '../attachments';
import type { Actions } from '../autonomy/actions';
import type { BackgroundHost } from '../autonomy/background';
import { type DataKind, type Label, UNLABELLED } from '../autonomy/label';
import type { Browser } from '../browser';
import { todayString } from '../clock';
import {
  type Config,
  type HookEvent,
  isProjectMode,
  keepAlive,
  type Mode,
  numCtx,
  reasoningReplay,
  requestCtx,
  routeModel,
  sharedKinds,
} from '../config';
import { readSources } from '../interaction/citations';
import { CUT_CALL_NOTE, INTERRUPTED_NOTE } from '../interaction/strip';
import {
  keptOn,
  pinForTurn,
  readPins,
  type StaysFrom,
  type TurnPins,
  turnOf,
  whyItStays,
} from '../interaction/turnpins';
import type { SpentOn } from '../interaction/turnstats';
import {
  BackendError,
  type ContextOverflow,
  measuresCache,
  overflowOf,
  type ProviderStop,
  providerStop,
  type RequestMetrics,
  type Think,
} from '../llm/backend';
import { calibration } from '../llm/calibration';
import {
  alwaysThinks,
  askWhereModelsRun,
  chatStream,
  keptFrom,
  listModels,
  loadedModelsWithin,
  makeRoomFor,
  modelSeesImages,
  runsOnThisMac,
  type Stats,
  toolsSentTo,
  visionAtOnce,
} from '../llm/client';
import { lastModelUse, type ModelUse, modelServer, modelsUsed, modelsUsedSince } from '../llm/modeluse';
import {
  costOfFailed,
  isHosted,
  missingKey,
  ollamaLoads,
  placeOf,
  placesToAsk,
  providerAway,
  remoteModel,
  runsHere,
  serverOf,
  surelyHere,
  takesReasoningBack,
  whereToAsk,
} from '../llm/providers';
import { detailChars, type SentReasoning, sendableDetails } from '../llm/reasoningdetails';
import { learnRemoteContext, wantsRemoteContext } from '../llm/remotecontext';
import { type Carried, KeptBack, keptBack, mayGet, whyKept } from '../llm/share';
import { countLoad, prefixBytes, type SessionSlot, sessionSlot } from '../llm/slotcache';
import { MONEY_STAYS_HERE, mustStayHere } from '../llm/stayshere';
import {
  clampLevel,
  LLAMA_THINK_BUDGET,
  levelOf,
  offeredLevels,
  savedLevel,
  startingLevel,
  type ThinkLevel,
  thinkOf,
} from '../llm/thinklevels';
import { estimateDetails, estimateTokens, reasoningTokens } from '../llm/tokens';
import { stopLspIn } from '../lsp';
import type { Mockups } from '../mockup/mockups';
import type { Viewer3d } from '../model3d/viewer';
import { holdModel, letGoOfModel, restModel } from '../models/inuse';
import { noteServerSeen } from '../models/seen';
import { reloadCount, requestSampling, tunesWindow } from '../models/tune';
import { unloadedAt } from '../models/unloading';
import { realTarget } from '../pathutil';
import { canSandbox } from '../sandbox';
import {
  fileGone,
  loadSettings,
  projectProblem,
  type Rules,
  readAgain,
  readBlocked,
  runHooks,
  type Settings,
  saveRule,
  unattendedSettings,
  withAddedRules,
} from '../settings';
import { type CompactedCount, type LoadedSession, sessionImages, type Waited } from '../store/db';
import { SessionPerf, type StepType, setTelemetry } from '../telemetry';
import { EXPERT_QUESTIONS } from '../tools/expert';
import { pruneImages } from '../tools/images';
import { toolSurface } from '../tools/meta';
import { namedIn, Openable } from '../tools/openable';
import { exitPlanTool, numberedSteps, planTool, renderPlan, stepsFromText } from '../tools/plan';
import {
  type ExpertAnswer,
  type ExpertFile,
  type PlanStep,
  type Risk,
  type ToolContext,
  type ToolDef,
  type ToolResult,
  toOllamaTool,
  traitsOf,
} from '../tools/registry';
import { SCREEN_TOOL } from '../tools/screen';
import { killJobsIn, runCommandTool, takeJobNotices } from '../tools/shell';
import { view3dTool } from '../tools/view3d';
import { targetUrl, WEB_SEARCH } from '../tools/web';
import type { RequestCost } from '../util/cost';
import { countOf } from '../util/count';
import { inOneLine, nameInOneLine, normalizeText } from '../util/text';
import { unlessStopped } from '../util/unlessstopped';
import { untilStopped, within } from '../util/within';
import { type Approval, approvalFor } from './approval';
import { AutoCheckGate } from './autocheck';
import { carriedBy, NO_ACTIONS } from './background';
import { autoVerify } from './checks';
import {
  type CompactOutcome,
  compactionNeed,
  compactionPoint,
  compactionPrompt,
  DIGEST_SCHEMA,
  digestBatches,
  digestItems,
  digestRequest,
  droppedTurnsRequest,
  keepFrom,
  latestTurn,
  leftOutNotice,
  mergePinned,
  messageTokens,
  oldToolOutput,
  PINNED_SCHEMA,
  type PinnedFacts,
  parseDigests,
  parsePinned,
  renderTurns,
  shortenMessages,
  withDigests,
} from './compaction';
import { adviceMessage, CONSULT_TOKENS, consultMessages } from './consult';
import { withPipedNote } from './contextnote';
import { continuation, standalone, standaloneAnswer, standaloneText } from './continuation';
import { Conversation, danglingResults, type Memo, type View } from './conversation';
import { DraftedCalls } from './draftcall';
import { type Egress, EgressGuard, UNKNOWN_COMPACTED } from './egress';
import { EgressPolicy } from './egresspolicy';
import type { AgentEvent, ApprovalAnswer, ApprovalRequest } from './events';
import { EXPERT_ANSWER_TOKENS, EXPERT_TOKENS, type ExpertRequest, expertRequest } from './expert';
import { runVerify } from './feedback';
import { type FileHistory, openFileHistory } from './filehistory';
import {
  announcesNextStep,
  browserTools,
  CONTINUE_MESSAGE,
  FINISH_CHECK_MESSAGE,
  thoughtCallMessage,
  tryItMessage,
} from './finishnudges';
import { ANYWHERE, LabelGuard, labelOfMessage, type Outgoing } from './labels';
import { applySetting, takeSettings } from './livesettings';
import { type CarriedReasoning, carriedReasoning, keptReasoning, withReasoningRefused } from './ownreasoning';
import { shownReading } from './reading';
import { RequestRecorder } from './recorder';
import { refusedStepsNotice } from './refused';
import {
  answeredBy,
  asSentence,
  giveBack,
  goOnWithout,
  leaveOutAfterRefusal,
  leaveOutUnseen,
  type PictureReader,
  pictureFault,
  leftOutNotice as pictureNotice,
  refusedOutright,
  type WithoutPictures,
  withPictureNews,
} from './refusedpicture';
import {
  foreignModels,
  otherProgramNotice,
  PS_TIMEOUT_MS,
  type ReloadCause,
  type ReloadFacts,
  reloadVerdict,
} from './reloadcause';
import { type AgentReport, parseReport, REPORT_SCHEMA } from './report';
import {
  asSent,
  type BuiltRequest,
  buildRequest,
  canonicalMessage,
  type FrozenPrefix,
  freezeTools,
  type OwnReasoning,
  type ReasoningReplay,
  type StoredMessage,
  sameFor,
  sending,
  shownInstead,
} from './request';
import { restartableServer, restartNotice } from './restart';
import { titleFrom, titleFromText, touchedPlan } from './revise';
import { type LengthStop, lengthStop, type Salvaged, salvageCutOff } from './salvage';
import { type ReadRow, SavedCopy, type Snapshot } from './savedcopy';
import { firstUnseenLine, type KnownLines, knownLines, showsMore } from './seen';
import { pictureSharing } from './sharedpicture';
import { TurnSpending } from './spending';
import { withSpokenContext } from './spoken';
import { NOTHING_OWED, owedBy, owedIn, type Steering, withSteerContext, withWorkCutShort } from './steer';
import { heldInContext } from './storedcall';
import { runSubagent } from './subagent';
import { observeThinkToggle, routeThinking, storedToggleUnsafe, thinkingRefusedNotice } from './think';
import { toolAsked } from './toolcall';
import { type ApprovedReads, callsRunAgent, ToolRunner, type ToolRunnerHost } from './toolrunner';
import {
  abortableDelay,
  brokenOffNotice,
  hostedBusy,
  hostedRetryDelay,
  hostedRetryNotice,
  type StepFailure,
  stepFailure,
  stoppedAnswerNotice,
  waitedNotice,
} from './turn';
import { type CountedSize, type TurnGuard, TurnState } from './turnstate';
import { type Trip, Watchdog } from './watchdog';

export { type Approval, approvalFor } from './approval';

export type { AgentEvent, ApprovalAnswer, ApprovalRequest } from './events';
export { type AgentReport, parseReport, renderReport } from './report';

export interface SessionInit {
  config: Config;
  mode: Mode;
  cwd: string;
  model: string;
  tools: ToolDef[];
  systemPrompt: (s: Session) => string;
  /**
   * Runs before each turn; may yield UI events and return extra context for the user message. `runsOn` is the model the
   * turn starts on, which `s.model` isn't yet when the heavy model keeps the work that the message goes on with.
   */
  beforeTurn?: (
    s: Session,
    input: string,
    signal: AbortSignal,
    words: TurnWords,
    runsOn: string,
  ) => AsyncGenerator<AgentEvent, string | undefined>;
  id?: string;
  messages?: Message[];
  title?: string | null;
  /** Build a subagent session (provided by modes, which knows the tools and prompts). */
  makeAgent?: (parent: Session, agent: string) => Session | undefined;
  /**
   * The egress taint saved with the session: text when it read something, '' when it read nothing, null when it was
   * saved before quail kept it.
   */
  egress?: string | null;
  /** What the conversation had read, as saved with it (LabelGuard.toSave); null when saved before quail kept that. */
  label?: string | null;
  /**
   * The folder the saved messages' calls ran in, when the conversation goes on in another: the project, for a worktree
   * of it. Judged from the worktree, a file read in the project counted as one outside it, from then on.
   */
  savedIn?: string;
  /** The pinned facts and summary a saved session carried (see saveSession); absent for one saved before they were kept. */
  pinned?: PinnedFacts;
  summary?: string;
  /**
   * What compaction had taken from the front of a saved session; null when it was saved before quail kept that, and
   * absent for a new conversation.
   */
  compacted?: CompactedCount | null;
  /** Whether a saved session holds the owner's money records (Session.holdsMoney). */
  holdsMoney?: boolean;
  /** The note saved with the session (Session.textHeldBack); absent for none, or when it was saved before the note was. */
  textHeldBack?: number;
  /**
   * The size of a saved session as the model's server last counted it, images included; 0 or absent when unknown. So a
   * reopened conversation is compacted when it would have been, and not only after a first request that is too big.
   */
  promptTokens?: number;
  /** What /web had set in the conversation (Session.webChoice); absent when it followed the config. */
  webChoice?: Config['grounding'];
  /** A live conversation another Session handed over (a mode switch); the saved fields above are then not read. */
  conversation?: Conversation;
  /**
   * The conversation's file history (filehistory.ts): one with checkpoints (createSession), the one a mode switch
   * hands over, or a subagent's forwarding one. Without it the session keeps /undo and takes no checkpoints.
   */
  history?: FileHistory;
  /** Where the conversation is saved, handed over with it by a mode switch; else it is not saved yet. */
  savedCopy?: SavedCopy;
  /** Subagents: don't persist, don't run turn-level hooks or verify. */
  ephemeral?: boolean;
  /** Extra permission rules from the command line. */
  rules?: Partial<Rules>;
  /**
   * The user sees this conversation on a surface that draws tool cards: the terminal app, or quail's page over the
   * hub. The tools' text to the model depends on it (ToolContext.drawsCards), so it holds for the whole session, unlike
   * TurnOptions.interactive, which says that a person can answer an approval. Off unless the surface says so.
   */
  drawsCards?: boolean;
  /** Nobody is there to answer or to watch: a schedule started it, and it only looks things up (unattended.ts). */
  unattended?: boolean;
  /**
   * Quail started it itself, for this run: what its calls would leave behind is proposed, not done (background.ts).
   * Then nobody is there to answer either, so it is `unattended` too.
   */
  background?: BackgroundHost;
  /** What it can do about effects (src/autonomy/actions.ts). Without it an act that needs a row isn't done. */
  actions?: Actions;
  /** A subagent's: its parent's list (Session.openable). A conversation makes its own. */
  openable?: Openable;
  /** The conversation's 3D viewer, shared by every Session the conversation passes through (/code, /chat). */
  viewer3d?: Viewer3d;
  /** The conversation's mockups, shared the same way as viewer3d. */
  mockups?: Mockups;
  /** The conversation's browser: its pages and the sites the owner allowed in it, shared the same way. */
  browser?: Browser;
}

/** What a running turn needs from its caller: a way to cancel it, and a human to approve calls. */
interface TurnOptions {
  signal: AbortSignal;
  approve: (r: ApprovalRequest) => Promise<ApprovalAnswer>;
  /**
   * A person answers `approve` as the turn runs (the terminal UI). Only then does quail offer to rerun a command the
   * sandbox blocked; headless runs and the server return the sandbox hint instead (fail closed).
   */
  interactive?: boolean;
  /**
   * Whoever sent the message sits at this Mac: the terminal, or the desktop app. Only their turns can read the money
   * records, so unset, as for a browser, says no.
   */
  atThisMac?: boolean;
  /**
   * What the UserPromptSubmit hooks said about this message when they were run ahead of the turn (Session.promptHook),
   * so they run once. /retry and /edit ask first: they cut the conversation before the message is sent again.
   */
  hooked?: PromptHook;
  /** Lets the owner send a waiting message in at a step of the turn, which then ends for it (Steering). */
  steering?: Steering;
  /** Asked after each step whose calls were answered: whether the turn ends there, as a background run's does. */
  isOver?: () => boolean;
}

/** A turn's options, with what goes with the message that starts it. */
type MessageOptions = TurnOptions & {
  images?: string[];
  spoken?: boolean;
  /** The owner's own words in the message, and the paths in them that aren't theirs (StoredMessage). */
  ownWords?: string;
  unread?: string[];
  /** How many images of a retried or edited message are gone (StoredMessage): the model is told again. */
  imagesGone?: number;
  /** What the transcript and title show in place of a prompt quail wrote (StoredMessage.label). */
  label?: string;
  /** What the owner typed for text they didn't write, or did not write all of (StoredMessage.typedLine). */
  typedLine?: string;
  /** What a search may be planned from, for a message nobody typed that asks for one all the same. Not kept with it. */
  searchFor?: string;
  /** The turn before this message ended for it (TurnOptions.steering), also when it is sent again since. */
  steers?: boolean;
  /** Where the message waited until this turn, noted as being sent until the conversation is saved with it. */
  waited?: Waited;
  /**
   * Whose words are in a message that code put together, and which private data. Without it such a message counts as
   * one nobody can account for (labelOfMessage), which says nothing of the mail in it.
   */
  brings?: Label;
};

const MONEY_REMEDY = 'Pick a model on this Mac, or start a new conversation.';

/** Why the heavy model doesn't get the conversation (Session.sendsOutTo). */
const notSentTo = (heavy: string, out: StaysFrom): string =>
  `Didn't send this conversation to ${heavy}: it ${whyItStays(heavy, out)}`;

/** What the owner said with a message, as what is looked up for it reads it (SessionInit.beforeTurn). */
export interface TurnWords {
  /** Chooses the memories: what they typed, or all of a prompt quail wrote, which stands for their words. */
  typed: string;
  /**
   * Plans a web search, whose query leaves the machine: only what they typed. Such a prompt can hold a file or a
   * command's output, so for one it is the slash command and what an edit added (typedWords), and nothing when the
   * caller doesn't say what was typed.
   */
  searchable: string;
  /** What a transcript shows for the message, which its checkpoint is named by. */
  shown: string;
}

type SaidWith = Pick<MessageOptions, 'ownWords' | 'typedLine' | 'label' | 'searchFor'>;

function turnWords(input: string, words: SaidWith): TurnWords {
  const { ownWords, searchFor } = words;
  return {
    typed: ownWords === undefined ? input : typedWords({ ownWords }),
    searchable: searchFor ?? typedWords(words),
    shown: shownInstead(words) ?? input,
  };
}

/** See Session.compact. */
interface CompactOptions {
  budget?: number;
  tell?: (notice: string) => void;
}

/** The addresses a message brings that were there before the model: those its owner typed, and those a search gave. */
const addressesGiven = (m: StoredMessage): string[] => [
  ...(m.role === 'user' ? namedIn(typedWords(m)).map(targetUrl) : []),
  ...(readSources(m.sources) ?? []).map((s) => s.url),
];

/** The owner's message as the conversation stores it; `content` has what quail put in front of their text. */
function ownersMessage(content: string, opts: MessageOptions): StoredMessage {
  // `at` is for the transcript a client draws (StoredMessage); buildRequest never sends it.
  const message: StoredMessage = { role: 'user', kind: 'owner', content, at: Date.now() };
  if (opts.ownWords !== undefined) message.ownWords = opts.ownWords;
  // Text that isn't the owner's always says what they typed for it, if only that it was nothing: an edit goes by that,
  // and a message with neither is from before quail kept the line.
  const typedLine = opts.typedLine ?? (opts.ownWords === undefined ? '' : undefined);
  if (typedLine !== undefined) message.typedLine = typedLine;
  if (opts.unread?.length) message.unread = opts.unread;
  if (opts.label) message.label = opts.label;
  if (opts.images?.length) message.images = opts.images;
  if (opts.imagesGone) message.imagesGone = opts.imagesGone;
  if (opts.steers) message.steers = true;
  return message;
}

/** The UserPromptSubmit hooks' verdict on a message; `outcome` is undefined when no such hook is set. */
export interface PromptHook {
  outcome: Awaited<ReturnType<typeof runHooks>> | undefined;
  /** Stop ended the hooks, so none of them can be taken to have let the message through. */
  stopped?: boolean;
}

/** The notice when older tool output was compacted (digested, or removed where no digest came back) to make room. */
export const TRIMMED_NOTICE = 'Context nearly full — compacted older tool output';

/** The notice when a hosted model stops getting its own reasoning back (forgetReasoning) to make room. */
const REASONING_LEFT_OUT = 'Context nearly full — left out what the model reasoned so far';

/** What to do about a model whose window the conversation, or quail's instructions alone, can't be made to fit. */
const LARGER_WINDOW_ADVICE =
  'Switch to a model with a larger window with /model, or start its server with a larger one and set that under [context] in config.toml.';

/** The notice when a command's model takes the conversation to a provider it has not been to. */
const sentToProvider = (model: string, provider: string, own: string) =>
  `This command runs on ${model}, so your conversation is sent to ${provider}. Take \`model:\` out of its file to keep it on ${own}.`;

/** The notice a blocked message gets, in the transcript and as a refused /retry or /edit. */
export const blockedByHook = (why: string) => `A UserPromptSubmit hook blocked this message: ${why}`;

/**
 * The end of what is said of a hook that ended what quail started itself. What the hook said stays out: it can be
 * anything on this Mac, and the reason such a session failed goes where its label doesn't (BackgroundHost.draft).
 */
const SEE_HOOKS = 'Hooks are under [[hooks]] in config.toml.';

/** How the message begins with which a Stop hook sends an answer back. */
const STOP_HOOK = '[Stop hook]';

const STOPPED_BEFORE_HOOK =
  'This message was not sent: you stopped it before the UserPromptSubmit hook had let it through.';

export class Session {
  /** Models seen re-reading the prompt on a think toggle this session: the router leaves them alone. */
  private toggleUnsafe = new Set<string>();
  id: string;
  config: Config;
  mode: Mode;
  cwd: string;
  model: string;
  /**
   * The conversation's own model while a turn runs on another: the one a custom command names (pinForTurn) or the heavy
   * one (handOver).
   */
  awayFrom?: string;
  /** The providers a command of this conversation sent it to since it was opened (newToProvider). */
  private toldProviders = new Set<string>();
  /** What the custom command that started the running turn names for it (pinForTurn); stored with its message. */
  pins?: TurnPins;
  /** Puts back what those pins changed, while a turn has them (pinForTurn). */
  unpin?: () => void;
  /** Off, on, or a level; `true` is the provider's default. Set from the model's starting level. */
  think: Think;
  auto: boolean;
  /** Sampling seed for every request this session makes; unset in normal use (set by `quail eval --runs`). */
  seed?: number;
  /** How long the servers on this Mac may take to say where their models run, in ms (learnWhereModelsRun). */
  whereLimitMs = 5000;
  /** The first wait before asking a busy or unreachable hosted provider again; each later wait doubles it. */
  hostedRetryMs = 2000;
  /** The model that last replied here since the conversation was opened: another one may get other texts (takenOver). */
  private answeredBy: string | undefined;
  /**
   * Set while the session's model goes on with a conversation that another one answered in before it, and whether what
   * it gets of the long messages was cut since it took over: that is done once, and after it a summary makes room.
   */
  private takenOver?: 'uncut' | 'cut';
  tools: ToolDef[];
  /**
   * The history, its summary and pinned facts, positions and memos (see conversation.ts). Read it through `view`;
   * change it only through `apply`. Replaced whole by /clear.
   */
  conversation: Conversation;
  /**
   * Memos for what this turn's message tells the model (the git status), recorded with the message when it is added.
   * A message a UserPromptSubmit hook blocks never reaches the model, and so never records them.
   */
  turnTells: Partial<Record<Memo, string>> = {};
  title: string | null;
  /**
   * The size of the conversation as last counted (by the server, or by quail after it rewrote the history), and how
   * many messages that count covers: what was added since is estimated on top (promptTokens). `model` is whose it is:
   * another may get more or less of a long message (countedTokens).
   */
  private counted: CountedSize = { tokens: 0, messages: 0, model: '', reasoning: 0 };
  /**
   * The last count of each model's server, and the messages it covers: for when the model gets the conversation back.
   * `estimated` when the server's reply had no count, so the number is quail's.
   */
  private countedBy = new Map<
    string,
    { tokens: number; messages: readonly StoredMessage[]; reasoning: number; estimated: boolean }
  >();
  /** What carriedTo last found, and what it was asked about: it reads the whole conversation, pictures included. */
  private lastCarried?: { about: unknown[]; carried: CarriedReasoning | undefined };
  /**
   * The context window a model's server named when it refused a request as too long, for one smaller than `[context]`
   * says: without it, compaction would aim at a size the server still refuses. Good until /tune has a server load a model
   * with new values: `reloads` is their count when the window was named.
   */
  private serverWindow = new Map<string, { tokens: number; reloads: number }>();
  /**
   * The window quail guessed for a model whose server refused a request without naming one: at most what it was sent.
   * Good for making room in that step, and for nothing after it.
   */
  private guessedWindow?: { model: string; tokens: number };
  /**
   * How many times quail's estimate a server counted for a request it refused (dense text: hashes, base64, some
   * scripts). Estimates are scaled by it until a request is answered, or the room made would still be too little.
   */
  private underestimate = 1;
  /** The owner was told that images of this conversation are gone. */
  toldGone = false;
  /** The models the owner was told of that they refuse thinking as it is set (thinkingRefusedNotice). */
  toldThinking = new Set<string>();
  /** Where the conversation is saved, and what of it is. */
  savedCopy: SavedCopy;
  /**
   * What the user said "don't ask again" to this session: a tool's name for the whole tool, and for run_command the
   * rule its answer named (`run_command(npm test*)`), never the whole tool (see allowForSession).
   */
  allowed = new Set<string>();
  /**
   * Tool calls the model wrote as text, recovered by the parser rather than sent in the native field. Text can be
   * quoted from a file or a web page the model just read, so such a call always asks before it changes anything
   * (owner decision D3.3). Kept outside the message so the history sent back stays byte-identical.
   */
  private textCalls = new WeakSet<ToolCall>();
  /**
   * The raw argument text of calls quail could not read as JSON. History keeps them with `{}`, which every server
   * takes back; the model sees its text in the call's result.
   */
  private unreadArguments = new WeakMap<ToolCall, string>();
  /**
   * Command prefixes the user said to run outside the sandbox this session ("don't ask again" on the rerun dialog):
   * a matching auto-run command runs unsandboxed from the start (see matchesRerunPrefix).
   */
  unsandboxed: string[][] = [];
  /** The secret this conversation has read, and apart from it an outside file (shared with its subagents). */
  egress = new EgressGuard();
  /** Whose words this conversation has read, and which of the owner's private data. A subagent's starts as its parent's. */
  labels = new LabelGuard();
  /** The folder the saved messages' calls ran in, when it isn't `cwd` (SessionInit.savedIn). */
  readonly savedIn?: string;
  /** The conversation's 3D part and scene (view3d); saved with the session. */
  viewer3d?: Viewer3d;
  /** The conversation's mockups (the mockup tool); saved with the session. */
  mockups?: Mockups;
  /** The conversation's browser (the browser tool). Nothing of it is saved. */
  readonly browser?: Browser;
  /** The egress guard's rules for this session's calls, commands and checks (see egresspolicy.ts). */
  private policy = new EgressPolicy(this);
  /** Runs each tool call of a step (src/agent/toolrunner.ts). */
  private runner = new ToolRunner(this.runnerHost());
  /**
   * How ask and chat search the web (/web). Code and work have no use for it, and keep it for when the conversation
   * goes back to chat.
   */
  grounding: Config['grounding'] = 'off';
  /** What /web set in this conversation, saved with it; undefined while `grounding` follows the config. */
  webChoice?: Config['grounding'];
  /** Escalate to the heavy model when the turn keeps failing. */
  escalateAfter = 0;
  /**
   * The conversation's file history: the checkpoint before each turn, what each tool call changed, and /undo. It sits
   * beside `conversation` and is handed over with it on a mode switch; /clear keeps the object and starts it over (see
   * FileHistory.newConversation).
   */
  history: FileHistory;
  /** Plan mode: read-only investigation that ends with a plan for the user to approve. */
  planMode = false;
  /** The current task plan (plan tool / approved plan), re-shown to the model every step. */
  plan: PlanStep[] = [];
  /** Permission rules, hooks and checks for this project. */
  settings: Settings;
  ephemeral: boolean;
  /** Git branch (code and work mode send the status again when it changes; the memo is the conversation's). */
  gitBranch = '';
  /** Files with uncommitted changes at the last snapshot (the fullscreen header shows it). */
  gitChanges = 0;
  /** Set when running in a quail worktree. */
  worktree?: { path: string; branch: string };
  /** Per-turn scratch space for prompt builders (e.g. relevant memories). */
  turn: Record<string, unknown> = {};
  /** The questions this turn has put to the heavy model (ask_expert), answered or not. */
  private expertQuestions = 0;
  /** The message of the turn that has begun, from when it may be sent until it is in the conversation (saveAtExit). */
  arriving?: StoredMessage;
  /**
   * The last message sent is in no conversation, so that no request can carry it: the UserPromptSubmit hooks still
   * check it, or Stop came before they had let it through (#542). The front end gives it back to the owner.
   */
  unsent = false;
  /** It is `unsent` until the owner chooses a model (secretHeldBack), so what waits behind it must not go either. */
  heldBack = false;
  /** What ended the last turn before the model did; undefined when it finished, was interrupted or is running. */
  stoppedBy?: TurnGuard;
  /** It was the server's doing and not the model's: it broke its reply off with an error, or sent nothing for too long. */
  serverGaveUp = false;
  /**
   * The last turn ended for a message that the owner sent in, and that one's turn hasn't run. `handover`: it had been
   * handed to the heavy model by then. What it had still to check is with the messages (StoredMessage.owes).
   */
  private cutShort?: { handover?: { from: string; to: string } };
  /**
   * A call written as text didn't run, and the turn ended before the owner said yes to one (TurnState.sentBack). The next
   * turn's calls ask for it, as the later ones of that turn would have; so do the parent's when this is a subagent.
   * It is the position (View.position) of the message whose turn it was, so a cut to before that ends it; undefined
   * when there is no such call. Saved with the conversation.
   */
  textHeldBack?: number;
  /** The running turn, and the position of its message: what a save during it takes textHeldBack from. */
  private running?: { state: TurnState; from: number };
  /** Cache reuse, prefill and decode totals for this session (/perf, status line). */
  perf = new SessionPerf();
  /** User turns run in this session. */
  turns = 0;
  /** What the next request is for (see StepType). */
  nextStep: StepType = 'user';
  /** The "another program made Ollama reload the model" notice was shown; it is shown once per session. */
  private otherReloadNoticed = false;
  /** Detected build commands (checks.auto) the user allowed or declined this session. */
  private autoChecks = new AutoCheckGate();
  /** What the running turn paid for beside its replies. */
  private spending = new TurnSpending();
  /** Telemetry per request; it reads the session's current model, turn and step for each record. */
  private recorder = new RequestRecorder(() => ({
    id: this.id,
    turns: this.turns,
    model: this.model,
    mode: this.mode,
    host: this.config.host,
    ephemeral: this.ephemeral,
    nextStep: this.nextStep,
    think: this.think,
    perf: this.perf,
    spending: this.spending,
    lineage: this.conversation.view.lineage,
  }));
  private buildSystem: (s: Session) => string;
  private beforeTurn?: SessionInit['beforeTurn'];
  private makeAgent?: SessionInit['makeAgent'];
  /** The --allow and --deny rules this run was started with (kept when /resume switches sessions). */
  readonly cliRules?: Partial<Rules>;
  /** The project's settings file had a mistake and is gone: it is still looked for (retrySettings). */
  private settingsGone = false;
  /** What retrySettings found that the next turn shows. */
  private settingsNotice?: Extract<AgentEvent, { type: 'notice' }>;
  /** Whether the user sees this conversation where tool cards are drawn (SessionInit.drawsCards). */
  readonly drawsCards: boolean;
  /** Nobody is there to answer or to watch (SessionInit.unattended). */
  readonly unattended: boolean;
  /** The run a session belongs to that quail started itself (SessionInit.background). Shared with its subagents. */
  readonly background?: BackgroundHost;
  /** What this session can do about effects. Its subagents act through the same. */
  readonly actions: Actions;
  /**
   * The addresses its owner typed and those a search gave. With nobody there, a turn opens no other (unattended.ts); in
   * a chat that has read their calendar, another one asks first (EgressPolicy). Shared with its subagents.
   */
  openable: Openable;

  /**
   * The model the conversation is on, whatever the running turn uses: the one its saved copy names, so that a crash
   * mid-turn doesn't reopen it on a command's or the heavy one, and the one its prompt is written for.
   */
  get ownModel(): string {
    return this.awayFrom ?? this.model;
  }

  /**
   * Whether the conversation has read the owner's money records. Then nothing of it goes to a hosted model, whatever is
   * cut or summarised since: the check is where requests leave (chatStream). Saved with the conversation, and with each
   * copy.
   */
  get holdsMoney(): boolean {
    return this.egress.holdsMoney;
  }

  /**
   * Whether the model may leave something to a card this turn. Not in Talk mode: the user hears the reply, and may not
   * be looking.
   */
  get tellsOfCards(): boolean {
    return this.drawsCards && !this.turn.spoken;
  }

  constructor(o: SessionInit) {
    this.id = o.id ?? randomUUID();
    this.config = o.config;
    this.mode = o.mode;
    this.cwd = o.cwd;
    this.model = routeModel(o.config, o.model);
    this.history = o.history ?? openFileHistory({ cwd: o.cwd, conversation: this.id });
    this.think = thinkOf(startingLevel(o.config, this.model, o.mode));
    this.auto = isProjectMode(o.mode) && o.config.autoApprove;
    this.tools = o.tools;
    // A saved one is loaded (old shapes, dangling tool calls); a mode switch hands its live one over.
    const legacy = o.messages?.[0]?.role === 'system' && o.messages[0].content.startsWith('[summary]');
    this.conversation =
      o.conversation ??
      Conversation.load(
        { messages: o.messages ?? [], summary: o.summary, pinned: o.pinned, compacted: o.compacted },
        { newestCheckpointCount: this.history.newestSaved },
      );
    this.title = o.title ?? null;
    this.savedCopy = o.savedCopy ?? new SavedCopy(this.id);
    this.takeCount(o.promptTokens);
    this.buildSystem = o.systemPrompt;
    this.beforeTurn = o.beforeTurn;
    this.makeAgent = o.makeAgent;
    this.ephemeral = !!o.ephemeral;
    this.cliRules = o.rules;
    this.drawsCards = o.drawsCards === true;
    this.viewer3d = o.viewer3d;
    this.mockups = o.mockups;
    this.background = o.background;
    this.browser = o.browser;
    this.unattended = o.unattended === true || !!o.background;
    this.actions = o.actions ?? NO_ACTIONS;
    this.openable = o.openable ?? new Openable();
    this.settings = this.readSettings();
    // A resumed or mode-switched conversation may already hold what it read. A saved one also carries its taint; one
    // saved before quail kept it ('egress' null) that has been summarized may have read anything (fails closed).
    const { messages, summary } = this.conversation.view;
    this.savedIn = o.savedIn;
    this.noteRead(o);
    if (o.holdsMoney) this.egress.holdMoney();
    const summarized = legacy || !!summary || messages.some((m) => m.content.includes('<conversation_summary>'));
    if (o.egress == null && summarized) this.egress.note(UNKNOWN_COMPACTED);
    this.textHeldBack = this.placedHeldBack(o.textHeldBack);
    this.webChoice = o.webChoice;
    takeSettings(this);
    setTelemetry(o.config.telemetry !== false);
  }

  /**
   * The system prompt and tool schemas, frozen at the session's first request so every later request starts with
   * the same bytes. Plan mode and permissions restrict tools by refusing calls, never by changing this list.
   */
  private prefix?: FrozenPrefix;
  private prefixDate = '';
  /**
   * The prompt cache saved on disk for this prefix (src/llm/slotcache.ts): undefined until the conversation's first
   * request decides, null when it doesn't apply (a hosted model, a subagent, a session that quail started itself, a
   * resumed conversation, `[local] slotCache` off).
   */
  private slotCache?: SessionSlot | null;

  /** A subagent may only run these (by name); everything else is refused. Undefined = no restriction. */
  allowedTools?: Set<string>;
  /** A subagent's role and rules, sent ahead of its task in the first user message. */
  brief?: string;
  /** Why a subagent runs on its parent's model and not on its own (createAgentSession): the owner is told. */
  kept?: string;

  /** Start from another session's frozen prefix (a subagent sharing its parent's cached system prompt and tools). */
  inheritPrefix(from: Session) {
    // The parent's slot holds its conversation: a restore would replace it, a save would store the wrong one.
    this.slotCache = null;
    this.prefix = from.frozenPrefix;
    this.surface = from.surface;
    this.prefixDate = from.prefixDate;
  }

  /**
   * For a copy of `original`'s conversation (/fork): its requests start with the bytes the original's do, so what the
   * model read of the prompt, the tools and the copied messages is reused. Its first message in a project still
   * carries the project's files again, as a session's first does. An original that has sent nothing yet has nothing to
   * share, and each builds its own. The tools stay this session's, by name: some keep what they last saw (screen),
   * which belongs to the other conversation.
   */
  sharePrefix(original: Session) {
    const { prefix, surface } = original;
    if (!prefix || !surface) return;
    const declared = new Set([...surface.core, ...surface.extras].map((t) => t.name));
    this.prefix = prefix;
    this.prefixDate = original.prefixDate;
    this.surface = toolSurface(
      this.tools.filter((t) => declared.has(t.name)),
      this.config.tools.surface,
    );
  }

  /** Tools the model can reach: the declared core set (incl. tool_search/call_tool) and the long tail. */
  private surface?: { core: ToolDef[]; extras: ToolDef[] };

  get frozenPrefix(): FrozenPrefix {
    if (!this.prefix) {
      const built = this.buildPrefix();
      this.surface = built.surface;
      this.prefix = built.prefix;
      this.prefixDate = todayString();
    }
    return this.prefix;
  }

  /** /web: how this conversation searches the web from now on, also when it is opened again. */
  chooseWeb(choice: Config['grounding']) {
    this.grounding = choice;
    this.webChoice = choice;
    this.savedCopy.chooseWeb(choice);
  }

  /** Whether `/web off`, or the config, keeps this conversation from searching the web: only ask and chat have it. */
  get searchOff(): boolean {
    return this.grounding === 'off' && !isProjectMode(this.mode);
  }

  /**
   * Whether the tools the model was given hold web_search; undefined before the first request, when they still follow
   * searchOff. Afterwards they stay as they are (the cache prefix): a search that is off is refused as it is called.
   */
  get offersSearch(): boolean | undefined {
    return this.prefix?.tools.some((t) => t.function.name === WEB_SEARCH);
  }

  /** The system prompt and tool schemas as they would be frozen now. Building has no side effects here. */
  private buildPrefix(): { prefix: FrozenPrefix; surface: { core: ToolDef[]; extras: ToolDef[] } } {
    const tools = this.searchOff ? this.tools.filter((t) => t.name !== WEB_SEARCH) : this.tools;
    const surface = toolSurface(tools, this.config.tools.surface);
    let system = this.buildSystem(this);
    if (surface.extras.length)
      system += `\n\n## More tools\nThese run through call_tool (tool_search shows their parameters):\n${surface.extras.map((t) => `- ${t.name}: ${t.description.split(/(?<=\.)\s/)[0]}`).join('\n')}`;
    return { prefix: { system, tools: freezeTools(surface.core.map(toOllamaTool)) }, surface };
  }

  /**
   * What /context measures. Before the first turn the prefix is only estimated, not frozen, so looking has no effect
   * on what the first turn sends (code mode's project files and map ride in that turn's message, not the prefix).
   */
  contextSnapshot() {
    const prefix = this.prefix ?? this.buildPrefix().prefix;
    return {
      system: prefix.system,
      tools: prefix.tools,
      messages: this.conversation.view.messages.map((m) => asSent(m, this.model)),
      model: this.model,
      budget: this.contextBudget,
      lastPromptTokens: this.lastPromptTokens,
      compactionPoint: compactionPoint(this.contextBudget, this.config.compaction),
    };
  }

  /** Every tool callable by name this session: the declared ones, the meta tools and the long tail. */
  private callable(): Map<string, ToolDef> {
    void this.frozenPrefix;
    return new Map([...this.tools, ...(this.surface?.core ?? [])].map((t) => [t.name, t]));
  }

  /** Rebuild the frozen prefix at the next request (new conversation, or tools changed before it started). */
  resetPrefix() {
    this.prefix = undefined;
    this.surface = undefined;
  }

  get numCtx() {
    return this.windowOf(this.model);
  }

  /** The context window `model` has: the configured one, or a smaller one its server named, or quail guessed. */
  private windowOf(model: string): number {
    const guessed = this.guessedWindow?.model === model ? this.guessedWindow.tokens : Number.POSITIVE_INFINITY;
    return Math.min(numCtx(this.config, model), this.namedWindow(model) ?? Number.POSITIVE_INFINITY, guessed);
  }

  /** The smaller window `model`'s server named, while it may still have it. */
  private namedWindow(model: string): number | undefined {
    const named = this.serverWindow.get(model);
    return named?.reloads === reloadCount() ? named.tokens : undefined;
  }

  /**
   * The model's server is known to refuse a request longer than its window. So does an Ollama that knows
   * `truncate: false`, which quail sends; a build that doesn't cuts the request and says nothing.
   */
  private get refusesTooLong(): boolean {
    return remoteModel(this.model) !== undefined;
  }

  /** The instructions and tool schemas fill the window by themselves, so no room made in the conversation helps. */
  private get instructionsFillWindow(): boolean {
    return this.prefixTokens(0) * this.underestimate >= this.numCtx;
  }

  /** The last count of the conversation's tokens; 0 before the first reply. Setting it counts every message so far. */
  get lastPromptTokens(): number {
    return this.countedTokens;
  }

  set lastPromptTokens(tokens: number) {
    const { length } = this.conversation.view.messages;
    this.counted = { tokens, messages: length, model: this.model, reasoning: tokens ? this.carriedChars() : 0 };
  }

  /**
   * Goes on from the count saved with the conversation: its model's own, when that wrote the last message. One saved in
   * the middle of a turn is partly quail's estimate (snapshot), which must not pass for a count (summaryRoom).
   */
  private takeCount(tokens = 0) {
    const { messages } = this.conversation.view;
    const saved = messages.some((m) => m.ownReasoning);
    this.counted = { tokens, messages: messages.length, model: this.model, reasoning: 0, saved };
    if (tokens && messages.at(-1)?.role === 'assistant' && answeredBy(messages) === this.model)
      this.countedBy.set(this.model, { tokens, messages, reasoning: 0, estimated: false });
  }

  /**
   * The reasoning that a request to `model` with the whole conversation takes along now (carriedReasoning). Before the
   * first request the instructions aren't settled, and one made for them as they were is good enough for a size.
   */
  private carriedTo(model = this.model): CarriedReasoning | undefined {
    if (!takesReasoningBack(model)) return undefined;
    const { messages, generation } = this.conversation.view;
    const about = [generation, model, this.prefix, toolsSentTo(model, this.prefix?.tools)];
    if (!this.lastCarried?.about.every((x, i) => x === about[i])) {
      const prefix = this.prefix ?? this.buildPrefix().prefix;
      const req = buildRequest({ prefix, history: messages, reasoning: 'drop', model });
      this.lastCarried = { about, carried: carriedReasoning(req, messages, model) };
    }
    return this.lastCarried.carried;
  }

  /** The replies whose reasoning a request to `model` takes along now, with it; undefined when no reply has any. */
  private reasoningTo(model = this.model): CarriedReasoning['replies'] | undefined {
    const kept = this.conversation.view.messages.some((m) => m.ownReasoning && m.ownReasoning !== 'gone');
    return kept ? this.carriedTo(model)?.replies : undefined;
  }

  /** How much reasoning goes along now with the first `count` messages (default: all), in detailChars. */
  private carriedChars(count?: number): number {
    const replies = this.reasoningTo();
    if (!replies) return 0;
    const { messages } = this.conversation.view;
    return messages.slice(0, count).reduce((n, m) => n + detailChars(replies.get(m) ?? []), 0);
  }

  /** The tokens of `chars` of reasoning (carriedChars); below zero for less of it. */
  private tokensOfReasoning(chars: number): number {
    const tokens = reasoningTokens(this.model, Math.abs(chars), { headroom: 0 }) * this.underestimate;
    return Math.sign(chars) * Math.round(tokens);
  }

  /** Share of the usable context the last request filled (0–1). */
  get contextUsage() {
    return this.lastPromptTokens / this.contextBudget;
  }

  system(): Message {
    return { role: 'system', content: this.frozenPrefix.system };
  }

  private readSettings(): Settings {
    return this.unattended
      ? unattendedSettings(this.config, this.cwd)
      : loadSettings(this.config, this.cwd, this.cliRules);
  }

  /** Reads the settings again, for /trust. A project file that is gone is still looked for. */
  reloadSettings() {
    this.settings = this.readSettings();
    this.settingsGone &&= !this.settings.projectFile;
  }

  /**
   * While the project's settings file has a mistake, looks again before each message, so that fixing the file is all it
   * takes to get its deny and ask rules back. A file that has gone since is looked for too. When part of the file
   * already applies, another look only adds rules (withAddedRules). readyMessage calls it before it attaches what the
   * message names, and the turn once more, for text that doesn't go through there; the turn then shows what changed. A
   * subagent keeps the settings its parent handed it.
   */
  retrySettings(): void {
    const held = this.settings;
    const before = projectProblem(held);
    if (this.ephemeral || !(before || this.settingsGone)) return;
    const next = this.readSettings();
    const gone = !next.projectFile;
    if (gone && this.settingsGone) return;
    this.settingsGone = gone;
    const kept = !!held.projectFile && !held.unreadable;
    this.settings = kept ? withAddedRules(held, next) : next;
    const now = projectProblem(this.settings);
    if (now && now === before) return;
    const wrong = gone ? fileGone(kept) : now;
    this.settingsNotice = wrong
      ? { type: 'notice', text: wrong }
      : { type: 'notice', text: readAgain(this.settings, next), tone: 'info' };
  }

  /**
   * For a conversation that goes on in this session: in another mode (switchMode), or as a copy (/fork). When the
   * project's settings file is gone or has a mistake now, `previous` keeps the rules it has from it, so they go on here
   * too, with what the file still adds, and so does looking for the file. A file without mistakes applies as it is now.
   * The settings are a copy: both conversations can go on, and a rule allowed in one is not the other's.
   */
  keepLooking(previous: Session): void {
    const gone = !this.settings.projectFile;
    const problem = projectProblem(this.settings);
    if (!gone && !problem) return;
    previous.retrySettings();
    const held = previous.settings;
    const kept = !!held.projectFile && !held.unreadable;
    if (!kept && !previous.settingsGone) return;
    // `previous` had no reason to look at a file it read without a mistake, so nobody has been told of this yet.
    const news = !previous.settingsGone && !projectProblem(held);
    this.settings = withAddedRules(structuredClone(held), this.settings);
    this.settingsGone = gone;
    this.settingsNotice = news ? { type: 'notice', text: problem ?? fileGone(kept) } : previous.settingsNotice;
  }

  /** The front end has just shown `texts` (what is wrong with the settings), so the next turn doesn't say one again. */
  settingsTold(texts: string[]): void {
    if (this.settingsNotice && texts.includes(this.settingsNotice.text)) this.settingsNotice = undefined;
  }

  save() {
    const { messages } = this.conversation.view;
    if (!messages.length || this.ephemeral) return;
    // What you typed, without the context quail added to it.
    if (!this.title) this.title = titleFrom(messages);
    this.store();
  }

  /** Nothing was said in the conversation: its row, if it has one, is there for the messages that wait in it. */
  get unsaid(): boolean {
    const { messages, summary } = this.conversation.view;
    return !messages.length && !summary;
  }

  /**
   * Keeps a conversation that nothing was said in for the messages that wait in it, which have nowhere else to be
   * saved: its row is named after the first of them (`waiting`), and the conversation itself once something is said.
   * Removes the row when none waits any more. Whether it is saved now.
   */
  keepUnsaid(waiting: string | undefined): boolean {
    if (!this.unsaid || this.ephemeral) return false;
    if (waiting === undefined) this.removeSaved();
    else if (this.savedUid === undefined) {
      const { about, ...now } = this.snapshot();
      this.savedCopy.save({ ...now, about: { ...about, title: this.title ?? titleFromText(waiting) } });
    }
    return this.savedUid !== undefined;
  }

  private removeSaved() {
    try {
      this.savedCopy.remove();
    } catch {}
  }

  /**
   * textHeldBack as it was `saved`. A position that this conversation can't vouch for could end the note at the wrong
   * cut, so it holds for any (0).
   */
  private placedHeldBack(saved: number | undefined): number | undefined {
    const { view } = this.conversation;
    return saved === undefined || (view.numbering.known && saved < view.position()) ? saved : 0;
  }

  /** Bring textHeldBack up to date with the running turn; the earliest call since the owner's last yes is the one kept. */
  private noteHeldBack() {
    if (!this.running) return;
    const { state, from } = this.running;
    const held = state.sentBack === 'now' || state.sentBack === 'asks';
    this.textHeldBack = held ? (this.textHeldBack ?? from) : undefined;
  }

  /**
   * save() for a quail that ends now (a signal, a closed window) and can't wait for its turn: the message sent last is
   * kept too when it is still waiting to go into the conversation, for a web search or a server that starts (#538).
   */
  saveAtExit() {
    if (this.arriving) this.add(this.arriving);
    this.arriving = undefined;
    this.save();
  }

  /** Save the conversation as it is now, where that is right (SavedCopy says when it is not). */
  private store() {
    this.noteHeldBack();
    const secondCopy = this.savedCopy.save(this.snapshot());
    if (secondCopy) this.title = secondCopy;
  }

  /** Taints the conversation with what its saved messages read, and with the taint and the label saved beside them. */
  private noteRead({ egress: saved, label }: Pick<SessionInit, 'egress' | 'label'>) {
    const { tools, viewer3d } = this;
    const cwd = this.savedIn ?? this.cwd;
    const { messages } = this.conversation.view;
    this.egress.resume(messages, { cwd, tools, saved, viewer3d });
    this.labels.resume(label, !this.unsaid);
    if (!this.unattended) this.openable.add(messages.flatMap(addressesGiven));
  }

  private snapshot(): Snapshot {
    const { saved, generation } = this.conversation.view;
    return {
      generation,
      // What was added since the count is estimated: the count is saved as one of the whole conversation, without the
      // reasoning that goes along, since that may not go any more where the conversation is opened (another day's date).
      words: {
        ...saved,
        promptTokens: this.lastPromptTokens && Math.max(1, Math.round(this.promptTokens() - this.reasoningSize)),
      },
      about: {
        mode: this.mode,
        model: this.ownModel,
        title: this.title,
        egress: this.egress.toSave,
        holdsMoney: this.holdsMoney,
        label: this.labels.toSave,
        checkpoints: this.history.saved,
        view3d: this.viewer3d?.saved,
        mockups: this.mockups?.saved,
        textHeldBack: this.textHeldBack,
        grounding: this.webChoice,
        // A chat has none, also one that goes on with what quail had with itself: from then on it is the owner's.
        purpose: this.background?.run.purpose ?? '',
      },
      cwd: this.cwd,
    };
  }

  /**
   * Saves a copy of the conversation's first `count` messages as a conversation of its own, titled `title`, and
   * returns its row (/fork). This session and its own row stay as they are. Throws when the copy can't be saved.
   *
   * What the conversation has read (the egress taint and the label) goes with the copy whole, also when the message that
   * read it is left out, as cutTo keeps it: what is left was shaped by it. Messages are judged while they are all here,
   * whatever the guard's setting, since the copy can't be judged by one it doesn't have. The checkpoints stay behind:
   * both conversations are in one folder, and rewinding the files under both would lose work.
   */
  saveFork(title: string | null, count: number): LoadedSession {
    const { view } = this.conversation;
    this.egress.scan(view.messages, this.cwd);
    const { words, about, ...now } = this.snapshot();
    const whole = count >= view.messages.length;
    const held = this.textHeldBack;
    return this.savedCopy.fork(
      {
        ...now,
        // The server's count is of the whole conversation; a part of it is counted by its first request.
        words: { ...words, messages: words.messages.slice(0, count), promptTokens: whole ? words.promptTokens : 0 },
        about: {
          ...about,
          title,
          checkpoints: undefined,
          textHeldBack: held !== undefined && held < view.position(count) ? held : undefined,
        },
      },
      this.egress.toCopy,
    );
  }

  /** The conversation was made from this saved row, so its next save goes on from that one. */
  resumed(saved: ReadRow) {
    this.savedCopy.read(saved, this.snapshot());
  }

  /**
   * Take in what another window saved to this conversation since this session read or saved it. For the moment before
   * the owner's next message or change, and when a page opens the conversation again (`reopened`, which also brings a
   * second copy back to the conversation it came from). Returns the sentence that tells the owner; undefined when there
   * was nothing new, or this side has unsaved words of its own: then the save decides.
   *
   * Turns added at the end are added here, so the bytes already sent stay as they were and the model's cached prefix
   * holds. A conversation that was cut or compacted elsewhere is read again whole; the frozen prefix still stays.
   */
  catchUp(o: { reopened?: boolean } = {}): string | undefined {
    if (this.ephemeral) return;
    const before = this.snapshot();
    const hadRead = this.policy.anyRead() !== undefined;
    const saved = this.savedCopy.newer(before, o.reopened ? this.id : undefined);
    if (!saved) return;
    const newer = { ...saved, messages: sessionImages(saved.id, saved.messages) };
    const elsewhere = this.savedCopy.uid !== newer.uid && this.savedCopy.id !== undefined;
    this.conversation = this.conversation.goneOn(newer, { newestCheckpointCount: this.history.adopt(newer.id) });
    // As for a resumed conversation: the slot may hold what the other window had answered, so nothing replaces it.
    this.slotCache = null;
    this.title = newer.title;
    this.textHeldBack = this.placedHeldBack(newer.textHeldBack);
    // An off here stays, typed here or kept by /resume in a run that was off: only /web in this window ends it.
    const keptOff = this.webChoice === 'off' || (this.grounding === 'off' && this.config.grounding !== 'off');
    if (newer.grounding && !keptOff) {
      this.webChoice = newer.grounding;
      applySetting(this, 'grounding');
    }
    // The part first: what the messages did with it is judged by its file.
    if (newer.view3d) void this.viewer3d?.restoreSaved(newer.view3d);
    this.noteRead(newer);
    if (newer.holdsMoney) this.egress.holdMoney();
    if (!hadRead && this.egress.anyRead) this.egress.fromElsewhere = true;
    if (newer.mockups) this.mockups?.restoreSaved(newer.mockups);
    this.takeCount(newer.promptTokens);
    this.savedCopy.read(newer, this.snapshot(), before);
    return elsewhere
      ? `This is how the conversation went on in the other window. What was said here is saved as “${before.about.title}”.`
      : 'This conversation went on in another window. It is up to date here now.';
  }

  /**
   * The id to come back to this conversation with: its own, that of the second copy it is saved as, or the one /clear
   * in another window gave it; undefined once its saved row is gone.
   */
  get savedId(): string | undefined {
    return this.savedCopy.id;
  }

  /** Which saved conversation this is, wherever it is saved (SavedAt.uid); undefined while it is not saved. */
  get savedUid(): string | undefined {
    return this.savedCopy.uid;
  }

  /** Why the last save left something out, or undefined when all of the conversation is saved. */
  get unsaved(): string | undefined {
    return this.savedCopy.unsaved;
  }

  /** The owner names the conversation, here and in its saved row. */
  rename(title: string) {
    this.title = title;
    this.savedCopy.rename(title);
  }

  /** What the owner should hear about the last saves, once (SavedCopy.takeNotice). */
  saveNotice(): string | undefined {
    return this.savedCopy.takeNotice();
  }

  /**
   * Saves, and returns a notice when there is something about it the user hasn't been told (saveNotice). Called
   * after every step of a turn, so a turn cut off by a crash, a close or a stop loses at most the step it was on.
   */
  private saveAndReport(): AgentEvent | undefined {
    this.save();
    const text = this.saveNotice();
    return text === undefined ? undefined : { type: 'notice', text };
  }

  /**
   * Stop what this session started in its folder: the language servers rooted there and its background jobs. For
   * front ends that run a session and then move on (eval and bench tasks, a server forgetting a session); the
   * interactive app and `-p` stop everything at exit instead. Servers and jobs are per folder, not per session, so
   * another live session in the same folder loses them too (a language server restarts on its next use).
   */
  close() {
    stopLspIn(this.cwd);
    killJobsIn(this.cwd);
    letGoOfModel(this);
    void this.browser?.forget();
  }

  /**
   * Start a new conversation in this session: an empty one, a new lineage, and an empty checkpoint list (#215).
   *
   * By default the session gets a new id, and the old conversation, if it was saved, stays saved under the old one
   * (the terminal: /resume brings it back). `archiveAs` is for a client that has this conversation open by its id (the
   * hub and the host key every request by it): the id stays, and the old conversation is now the one saved under
   * `archiveAs`, where the caller must already have moved it (archiveSession), or the new conversation's first save
   * would overwrite it. /undo starts over either way, and the old conversation's undo stack goes with it
   * (FileHistory.newConversation).
   */
  clear(o: { archiveAs?: string } = {}) {
    const { unsaid } = this;
    // The mockups and the part in the 3D viewer stay in their panes. They have no label, and can hold the words of what
    // was read, so they go with a conversation that a model which isn't on this Mac may not have.
    if (this.holdsMoney || keptBack(false, this.carries()).length) {
      this.mockups?.forget();
      this.viewer3d?.forget();
    }
    this.egress.reset();
    this.labels.reset();
    this.openable = new Openable(this.openable.most);
    // A yes to a site was for the conversation that ends here.
    void this.browser?.forget();
    this.cutShort = undefined;
    this.textHeldBack = undefined;
    // A new conversation: a new lineage, so the next request is not compared with the last one.
    this.conversation = Conversation.load();
    this.perf = new SessionPerf();
    this.turns = 0;
    this.plan = [];
    this.sinceCompaction = Number.POSITIVE_INFINITY;
    this.lastPromptTokens = 0;
    this.underestimate = 1;
    this.prefix = undefined;
    this.surface = undefined;
    this.slotCache = undefined;
    this.toldProviders.clear();
    if (!o.archiveAs) this.id = randomUUID();
    // Its row, if it has one, only holds messages that wait: it stays theirs (archiveSession doesn't move it).
    if (!unsaid || !o.archiveAs) this.savedCopy = new SavedCopy(this.id);
    this.history.newConversation(this.id, o.archiveAs);
    this.title = null;
  }

  /** Requests since the last compaction (hysteresis: it never fires again right away). */
  private sinceCompaction = Number.POSITIVE_INFINITY;

  /**
   * Tokens of context the model can actually use: the measured effective context (`quail bench context`) or
   * num_ctx, whichever is smaller, minus room for the reply.
   */
  get contextBudget(): number {
    return this.budgetFor(this.model);
  }

  /** The context budget `model` would have in this session (see contextBudget). */
  budgetFor(model: string): number {
    const ctx = this.windowOf(model);
    const measured = calibration(model).contextBudget?.tokens;
    return Math.max(1024, Math.min(measured ?? ctx, ctx) - this.replyRoom(ctx));
  }

  /**
   * Ask the providers of a hosted model this turn may use (the session's, and the heavy one it can escalate to) for
   * their context windows, the first time only. Waits at most two seconds: a slow provider finishes in the background
   * and the window applies from the next step.
   */
  private async learnContextWindows(signal: AbortSignal): Promise<void> {
    const heavy = this.config.models.heavy && routeModel(this.config, this.config.models.heavy);
    // One that gets nothing of this conversation isn't asked: a hosted server is to hear nothing at all from it.
    const mayAsk = (m: string) => !mustStayHere(this.config.host, m, this.holdsMoney) && wantsRemoteContext(m);
    const models = [...new Set([this.model, heavy])].filter((m): m is string => !!m && mayAsk(m));
    if (!models.length) return;
    await untilStopped(signal, within(2000, Promise.all(models.map((m) => learnRemoteContext(m)))));
  }

  /**
   * Tokens of a num_ctx window kept free for the reply: the decode cap, but at most REPLY_ROOM and a quarter of the
   * window. The cap is set high so a long file fits in one reply when there is room; reserving all of it would move
   * compaction of a 131072 window from about 96k tokens to 77k for the rare reply that long.
   */
  private replyRoom(ctx: number): number {
    // A decode cap of 0 means no cap; the reply still needs room.
    return Math.min(this.config.watchdog.maxTokens || REPLY_ROOM, REPLY_ROOM, Math.floor(ctx * 0.25));
  }

  /** Estimated tokens of `text` on this session's model; `headroom` as in estimateTokens (see also underestimate). */
  private textTokens(text: string, headroom?: number, model = this.model): number {
    return Math.ceil(estimateTokens(text, { model, headroom }) * this.underestimate);
  }

  /**
   * The estimated size of a message on this session's model, by its words: what a compaction leaves of it. `headroom` as
   * in estimateTokens.
   */
  private messageSizer(
    headroom?: number,
    model = this.model,
    carried?: CarriedReasoning['replies'],
  ): (m: Message) => number {
    const size = messageTokens(model, reasoningReplay(this.config, model), headroom, carried);
    return (m) => Math.ceil(size(m) * this.underestimate);
  }

  /** messageSizer for a request as the conversation is now: with the reasoning that goes back with a reply. */
  private requestSizer(headroom?: number, model = this.model): (m: Message) => number {
    return this.messageSizer(headroom, model, this.reasoningTo(model));
  }

  /** The tokens of the reasoning that goes along now. */
  private get reasoningSize(): number {
    return this.tokensOfReasoning(this.carriedChars());
  }

  /** Estimated tokens of the system prompt and tool schemas. Looking doesn't freeze them. */
  private prefixTokens(headroom?: number, model = this.model): number {
    const { system, tools } = this.prefix ?? this.buildPrefix().prefix;
    return estimateTokens(system + JSON.stringify(tools), { model, headroom });
  }

  /**
   * `counted`, for this session's model. Once something was left out of a message, another model's count says little:
   * it is then what this one's server last counted, while the messages that covers go to it as they did, or else the
   * other's count with the difference in the long messages, which is rougher. Reasoning that the count covers and that
   * goes back no more is taken off it (recounted).
   */
  private get countedTokens(): number {
    const { tokens, messages, model } = this.counted;
    if (!tokens) return 0;
    if (model === this.model || !this.shortenedBefore) return this.recounted(this.counted, messages);
    const now = this.conversation.view.messages.slice(0, messages);
    const own = this.countedBy.get(this.model);
    if (own?.messages.every((m, i) => now[i] && sameFor(this.model, m, now[i]))) {
      const sizeOf = this.requestSizer(0);
      const known = this.recounted(own, own.messages.length);
      return known + now.slice(own.messages.length).reduce((a, m) => a + sizeOf(m), 0);
    }
    const sizeOf = this.messageSizer(0);
    const more = (m: StoredMessage) => (m.sentTo ? sizeOf(m) - sizeOf(asSent(m, model)) : 0);
    return this.recounted({ ...this.counted, tokens: tokens + now.reduce((a, m) => a + more(m), 0) }, messages);
  }

  /**
   * The tokens of `counted`, which covers the first `count` messages, with the reasoning that goes along with them now.
   * Servers count less of the reasoning than its size suggests, down to none of it, so what no longer goes along takes
   * the count down to what the words take, and no further. A count from a save was taken down before (snapshot), by no
   * more than all the reasoning that is kept, which limits how far the words can take it up again.
   */
  private recounted(counted: Pick<CountedSize, 'tokens' | 'reasoning' | 'saved'>, count: number): number {
    const { tokens, reasoning, saved } = counted;
    const now = tokens + this.tokensOfReasoning(this.carriedChars(count) - reasoning);
    if (now >= tokens && !saved) return Math.max(1, now);
    const sizeOf = this.messageSizer(0);
    const covered = this.conversation.view.messages.slice(0, count);
    const words = covered.reduce((a, m) => a + sizeOf(m), this.prefixTokens(0));
    // In the size of its writer's tokens, by which the save took it off.
    const sizeKept = (m: StoredMessage) =>
      estimateDetails(m.by ?? this.model, keptReasoning(m)?.details ?? [], { headroom: 0 });
    const kept = saved ? covered.reduce((n, m) => n + sizeKept(m), 0) : 0;
    return Math.max(1, now, Math.min(tokens + kept, words));
  }

  /**
   * Tokens of a request that carries the first `count` messages (default: all): what the server counted, with the
   * messages added since, or left out, estimated. The count alone lags by whatever was just added, and a paste or a
   * step's tool results can be larger than everything before them.
   */
  private promptTokens(count = this.conversation.view.messages.length): number {
    const { messages } = this.conversation.view;
    const sizeOf = this.requestSizer(0);
    const size = (from: number, to: number) => messages.slice(from, to).reduce((a, m) => a + sizeOf(m), 0);
    const { counted, countedTokens } = this;
    if (!countedTokens) return this.prefixTokens(0) + size(0, count);
    return count < counted.messages
      ? countedTokens - size(count, counted.messages)
      : countedTokens + size(counted.messages, count);
  }

  /** The next request is longer than the whole context window: the server would refuse it, or cut it silently. */
  private get overWindow(): boolean {
    return this.promptTokens() > this.numCtx;
  }

  /**
   * The history a summary can be asked for as a continuation: all of it, or everything before the latest turn when
   * that turn is what no longer fits (the server has read the rest, so it is still a cache hit). Undefined when
   * neither leaves room for a reply: Ollama cuts the summary off at num_ctx. Measured
   * on gpt-oss:20b (num_ctx 32768) after an escalation: prompts of 32384 and 32087 tokens got summary requests that
   * both stopped at exactly 32768 tokens, so compaction came back unfinished and the history stayed too big.
   */
  private summarisable(): readonly StoredMessage[] | undefined {
    const { messages } = this.conversation.view;
    const latest = latestTurn(messages);
    // Before a turn's first step, the last reply is what filled the window. In a turn it is tool output, which can go.
    const starts = latest === messages.length - 1;
    const fits = (count: number) => this.promptTokens(count) <= this.numCtx - this.summaryRoom(count, starts);
    if (fits(messages.length)) return messages;
    return latest > 0 && fits(latest) ? messages.slice(0, latest) : undefined;
  }

  /**
   * Tokens to keep free when a summary of the first `count` messages is asked for: a whole reply's room, or at the
   * start of a turn SUMMARY_ROOM. An Ollama build that doesn't know `truncate: false` cuts the start of a request that is
   * too long and says nothing (refusesTooLong), so the summary would lack what it cut; for Ollama, the part that its
   * server has not counted may be a quarter larger than estimated.
   */
  private summaryRoom(count: number, starts: boolean): number {
    const kept = this.replyRoom(this.numCtx);
    if (!starts) return kept;
    if (this.refusesTooLong) return Math.min(kept, SUMMARY_ROOM);
    // More than a reply's room in a large window: the estimate is off by a share of what it covers.
    const uncounted = Math.max(0, this.promptTokens(count) - this.ownCount);
    return Math.min(Math.floor(this.numCtx * 0.25), SUMMARY_ROOM + Math.ceil(uncounted / 3));
  }

  /** What this model's own server counted of the conversation as it is now; 0 when it never did, or it was changed. */
  private get ownCount(): number {
    const own = this.countedBy.get(this.model);
    const now = this.conversation.view.messages;
    const same = own?.messages.every((m, i) => now[i] && sameFor(this.model, m, now[i]));
    return own && same && !own.estimated ? own.tokens : 0;
  }

  /**
   * Whether to summarize the history before the next request, make room without a continuation of it ('trim'), or
   * neither. A conversation not counted yet (just cut, or saved without a count) that fits is left alone: the server
   * has to read it once anyway, and the summary after that is a cache hit.
   */
  shouldCompact(): 'summarize' | 'trim' | false {
    const { compaction } = this.config;
    const next = this.promptTokens();
    const full = next > this.numCtx - this.replyRoom(this.numCtx);
    if (!full && (!this.lastPromptTokens || next <= this.contextBudget * compaction.trigger)) return false;
    // With nothing to take out a summary is no use, so it is held off as the cooldown holds it off.
    const since = this.compactionPlan() ? this.sinceCompaction : 0;
    if (full) return since >= compaction.cooldownSteps && this.summarisable() ? 'summarize' : 'trim';
    return compactionNeed(next / this.contextBudget, since, compaction);
  }

  /**
   * Make room for the next request, as much as it needs: a summary, then digests of old tool output, then whole old
   * turns. The last resort leaves the middle out of the longest texts (shortenToFit), and says so: for Ollama, which
   * may cut the request without a word, and after a server's refusal. A server that refuses is asked first, because
   * quail's estimate may be wrong. The latest turn is never dropped.
   */
  private async *makeRoom(state: TurnState, signal: AbortSignal): AsyncGenerator<AgentEvent> {
    if (this.refusesTooLong && this.instructionsFillWindow) return; // the refusal says so, and what to do
    const need = this.shouldCompact();
    // The latest turn doesn't count: a server that refuses is asked first whether that fits.
    const { messages } = this.conversation.view;
    const earlier = messages.slice(0, latestTurn(messages));
    const switched = this.answeredBy !== this.model;
    if (switched) this.takenOver = earlier.length ? 'uncut' : undefined;
    if (need && this.takenOver && this.keepsTexts(this.model, this.promptTokens())) return;
    const shortens = () =>
      switched
        ? this.shortenedBefore || this.tooLongFor(this.model, earlier).length > 0
        : this.takenOver === 'uncut' && this.isShortFor(this.model) && this.roomForLong(this.model) !== undefined;
    if (need && shortens()) {
      if (this.takenOver) this.takenOver = 'cut';
      yield* this.shortenForNext(this.model, state);
      if (!this.overWindow) return; // whatever else there is to compact can wait for the next step
    }
    if (need === 'summarize') {
      yield { type: 'compacting' };
      yield* this.compactAutomatically(signal);
    }
    if (need === 'trim' || this.overWindow) yield* this.dropOldest(state, signal);
    const leftOut = !this.refusesTooLong || state.refusal ? this.shortenToFit(state) : undefined;
    if (leftOut) yield { type: 'notice', text: leftOut };
  }

  /**
   * Leave out the reasoning that goes back to the model, digest old tool output, or drop whole old turns, each when the
   * one before was not there or not enough. The reasoning goes first since it goes anyway with a change before it. The
   * model works on without it, so that is done once a turn and for a real share of the window, or else the turn would
   * go on without any: more often only for a request that is over the window, which is no request otherwise.
   */
  private async *dropOldest(state: TurnState, signal: AbortSignal): AsyncGenerator<AgentEvent> {
    const reasoning = this.reasoningTo();
    const least = this.overWindow ? SUMMARY_SIZE : reasoningWorthRoom(this.contextBudget);
    if (reasoning && this.reasoningSize > least && (this.overWindow || !state.reasoningLeftOut)) {
      this.forgetReasoning(reasoning);
      if (!state.reasoningLeftOut) yield { type: 'notice', text: REASONING_LEFT_OUT };
      state.reasoningLeftOut = true;
      if (!this.overWindow) return;
    }
    if (await this.trimToolOutput(1, signal)) {
      yield { type: 'notice', text: TRIMMED_NOTICE };
      if (!this.overWindow) return;
    }
    const dropped = await this.dropOldTurns(signal);
    if (dropped.turns) {
      yield { type: 'notice', text: this.droppedTurnsNotice(dropped) };
    } else if (!this.overWindow && !state.fullContextNoticed) {
      // Nothing left to drop, and a summary may not fit either: say so once instead of retrying in silence.
      state.fullContextNoticed = true;
      yield { type: 'notice', text: this.fullContextNotice() };
    }
  }

  /** shortenFor this session's model, when the conversation is over its window. */
  private shortenToFit(state: TurnState): string | undefined {
    return this.overWindow ? this.shortenFor(this.model, state) : undefined;
  }

  /**
   * Shorten what requests to `model` carry of the conversation until it fits (shortenMessages), and return what to tell
   * the user; undefined when there was nothing to do, or they were told of it this turn. The conversation itself keeps
   * every word, and other models get what they got. Cut down to where compaction starts, not to the last token, so the
   * next steps don't have to cut again. With `long`, only those are cut when they alone can make the room
   * (roomForLong): the rest then stays as the model may have got it.
   */
  private shortenFor(
    model: string,
    state: TurnState,
    long?: { messages: readonly StoredMessage[]; room: number },
  ): string | undefined {
    const { messages, generation } = this.conversation.view;
    const window = this.windowOf(model);
    const prefix = this.prefixTokens(undefined, model);
    const { messages: some, room } = long ?? { messages, room: this.roomForMessages(model) };
    if (room <= 0) return undefined;
    const sizeOf = this.requestSizer(undefined, model);
    const cut = shortenMessages(some, room, sizeOf, (t) => this.textTokens(t, undefined, model), model);
    if (!cut.left.length) return undefined;
    const shortened = new Map(some.map((m, i) => [m, cut.messages[i]]));
    const next = messages.map((m) => shortened.get(m) ?? m);
    const changed = next.some((m, i) => !sameFor(model, m, messages[i]));
    if (changed && !this.conversation.apply({ kind: 'rewrite', basis: generation, map: () => next }).ok)
      return undefined;
    // Sized anew: a message that was cut takes the reasoning after it out of the request.
    if (model === this.model) {
      const sizeNow = this.requestSizer();
      this.lastPromptTokens = prefix + this.conversation.view.messages.reduce((a, m) => a + sizeNow(m), 0);
    }
    return changed && state.leavesOut(cut.left) ? leftOutNotice(cut.left, model, window) : undefined;
  }

  /** The tokens that messages cut for `model` may take: to where compaction starts, and less when they are cut again. */
  private roomForMessages(model: string): number {
    const prefix = this.prefixTokens(undefined, model);
    const target = Math.floor(this.budgetFor(model) * this.config.compaction.trigger) - prefix;
    // In a small window the prefix can fill most of that: the messages then get half of what it leaves.
    const room = Math.max(target, Math.floor((this.windowOf(model) - prefix) / 2));
    return this.isShortFor(model) ? Math.floor(room * CUT_AGAIN) : room;
  }

  /**
   * The messages that are too long for `model` alone (tooLongFor), with the room they have when all others stay as they
   * are; undefined when there are none, or that is less than half the room.
   */
  private roomForLong(model: string): { messages: StoredMessage[]; room: number } | undefined {
    const { messages } = this.conversation.view;
    const long = this.tooLongFor(model, messages);
    const all = this.roomForMessages(model);
    const sizeOf = this.requestSizer(undefined, model);
    const room = all - messages.reduce((a, m) => a + (long.includes(m) ? 0 : sizeOf(m)), 0);
    return long.length && room >= all / 2 ? { messages: long, room } : undefined;
  }

  /** Whether something was left out of a message for `model`'s own window. */
  private isShortFor(model: string): boolean {
    return this.conversation.view.messages.some((m) => m.sentTo?.[model]);
  }

  /**
   * Whether `model`, which takes over a conversation of `tokens` again, goes on with the short texts it has, up to all
   * the room but a reply's. Cut down to where compaction starts on each return, they were cut again after a reply or
   * two, and the model read everything from them on once more.
   */
  private keepsTexts(model: string, tokens: number): boolean {
    return this.isShortFor(model) && tokens <= this.budgetFor(model);
  }

  /** The owner's messages among `messages` that fill `model`'s window alone: sent there first, they are shortened. */
  private tooLongFor(model: string, messages: readonly StoredMessage[]): StoredMessage[] {
    const room = this.windowOf(model) - this.prefixTokens(0, model);
    const sizeOf = this.messageSizer(0, model);
    return messages.filter((m) => m.role === 'user' && sizeOf(sending(m, model)) > room);
  }

  /** Whether something was left out of a message for some model's window (StoredMessage.sentTo). */
  private get shortenedBefore(): boolean {
    return this.conversation.view.messages.some((m) => m.sentTo);
  }

  /**
   * Shortens the conversation for `model`, which takes it over and has no room for all of it, when messages in it were
   * shortened before or are too long for it alone. A summary would take those out of the conversation for every model,
   * only because of the switch. A model with as much room as one that has them short gets the same texts; for another
   * they are cut to its own room.
   */
  private *shortenForNext(model: string, state: TurnState): Generator<AgentEvent> {
    const { messages } = this.conversation.view;
    const names = new Set(messages.flatMap((m) => Object.keys(m.sentTo ?? {})));
    const twin = [...names].find((name) => this.budgetFor(name) === this.budgetFor(model));
    if (twin !== undefined && !names.has(model)) {
      const same = messages.map((m) => sending(m, model, m.sentTo?.[twin]));
      this.conversation.apply({ kind: 'rewrite', map: () => same });
      if (model === this.model ? !this.shouldCompact() : this.fitsModel(model)) return;
    }
    const leftOut = this.shortenFor(model, state, this.roomForLong(model));
    if (leftOut) yield { type: 'notice', text: leftOut };
  }

  /**
   * The server refused a request that carried the first `sent` messages: take its count and its window over quail's
   * estimate and `[context]`, so the room made next is measured by them. A server that names no window has at most
   * what quail thought it sent (guessedWindow). Returns what to tell the user the first time the window turns out
   * smaller than `[context]` says.
   */
  private noteOverflow(refused: ContextOverflow, sent: number): string | undefined {
    const known = this.numCtx;
    this.underestimate = 1;
    const sizeOf = this.requestSizer();
    const estimate =
      this.prefixTokens() + this.conversation.view.messages.slice(0, sent).reduce((a, m) => a + sizeOf(m), 0);
    const window = Math.min(known, refused.window ?? estimate);
    const tokens = Math.max(refused.tokens ?? estimate, window + 1);
    this.underestimate = Math.max(1, tokens / estimate);
    this.counted = { tokens, messages: sent, model: this.model, reasoning: this.carriedChars(sent) };
    if (window >= known) return undefined;
    if (refused.window === undefined) {
      this.guessedWindow = { model: this.model, tokens: window };
      return undefined;
    }
    this.serverWindow.set(this.model, { tokens: window, reloads: reloadCount() });
    const n = (x: number) => x.toLocaleString('en-US');
    if (tunesWindow(this.config, this.model))
      return `${this.model}'s server has a context window of ${n(window)} tokens, but quail counts on ${n(known)}. Open /tune to load the model again with its new window, or to set the window to ${window}.`;
    return `${this.model}'s server has a context window of ${n(window)} tokens, but [context] in config.toml says ${n(known)}. Set it to ${window} for this model, so quail makes room in time.`;
  }

  /** What to tell the user when old turns were dropped to make room: folded into the summary, or lost. */
  private droppedTurnsNotice(d: { turns: number; summarised: boolean }): string {
    const turns = `${d.turns} oldest turn${d.turns === 1 ? '' : 's'}`;
    if (d.summarised) return `Context full — summarized the ${turns} into the conversation summary.`;
    const kept = this.conversation.view.summary ? ', keeping the summary of what came before' : '';
    return `Context full — dropped the ${turns}${kept}. /compact summarizes instead.`;
  }

  /** Where the user gives `model` a larger context window, as the start of a sentence. */
  private raiseWindow(model: string): string {
    return tunesWindow(this.config, model) ? 'Raise its context window with /tune' : `Raise [context] for ${model}`;
  }

  /** What to tell the user when the latest turn fills the context by itself: /compact would find nothing to do. */
  private fullContextNotice(): string {
    return `The conversation nearly fills ${this.model}'s context (num_ctx ${this.numCtx}) and there is no old tool output left to drop. ${this.raiseWindow(this.model)} to give it more room.`;
  }

  /** Estimated tokens of the next request on `model`: the frozen prefix plus the whole history. */
  private promptEstimate(model: string): number {
    const tokensOf = messageTokens(model, reasoningReplay(this.config, model), undefined, this.reasoningTo(model));
    return this.prefixTokens(undefined, model) + this.conversation.view.messages.reduce((a, m) => a + tokensOf(m), 0);
  }

  /** Whether a tool's result can hold `text` uncut, with a tenth to spare for line numbers. */
  private fitsAnswer(text: string): boolean {
    const { maxOutputTokens } = this.config.tools;
    return maxOutputTokens <= 0 || estimateTokens(text, { model: this.model }) <= maxOutputTokens * 0.9;
  }

  /**
   * Whether a compaction leaves room for `text` before the next one is due. The model can then read all of it in
   * parts, a sixth of the room being for its calls, with one compaction on the way at most.
   */
  private fitsAfterCompaction(text: string): boolean {
    const { trigger, target } = this.config.compaction;
    const kept = Math.max(this.contextBudget * target, this.prefixTokens());
    return estimateTokens(text, { model: this.model }) * 1.2 <= this.contextBudget * trigger - kept;
  }

  /** Whether the history fits `model`'s budget without crossing the compaction trigger. */
  private fitsModel(model: string): boolean {
    return this.promptEstimate(model) <= this.budgetFor(model) * this.config.compaction.trigger;
  }

  /**
   * When the history is past the window and there is no tool output left to compact (a long chat), drop whole old
   * turns so the next request fits: otherwise Ollama truncates it silently, and can cut the system prompt (#16). The
   * turns are first folded into the pinned facts by a standalone summary request (the conversation itself no longer
   * fits, so a continuation can't be one); if that fails they are dropped as they are and any earlier summary rides on
   * the first kept message. Not for a server that refuses instead of cutting: there they stay until a summary holds
   * them. One cache break. `turns` counts the owner's messages dropped, at least 1 when anything went (0 when only the
   * latest turn is left, which is always kept, or the conversation changed meanwhile).
   */
  async dropOldTurns(signal?: AbortSignal): Promise<{ turns: number; summarised: boolean }> {
    const none = { turns: 0, summarised: false };
    const { messages, generation, numbering, pinned: previous } = this.conversation.view;
    if (!messages.some((m) => m.role === 'user')) return none;
    const tokensOf = this.messageSizer();
    const allowance = Math.max(
      512,
      Math.floor(this.contextBudget * this.config.compaction.target) -
        estimateTokens(this.frozenPrefix.system, { model: this.model }) -
        SUMMARY_SIZE,
    );
    const cut = keepFrom(messages, allowance, tokensOf);
    if (cut <= 0) return none;
    const facts = await this.summariseTurns(messages.slice(0, cut), previous, signal);
    if (!facts && this.refusesTooLong) return none;
    const pinned = facts && mergePinned(previous, facts);
    // Without pinned facts the turns are dropped, and any earlier summary rides on the first kept message.
    const applied = this.conversation.apply({ kind: 'compact', basis: generation, cut, pinned, tokensOf });
    if (!applied.ok) return none;
    // The owner's messages that went, counted as message numbers count them: a `!` run or a check is not a turn.
    const turns = applied.view.numbering.turns - numbering.turns;
    this.lastPromptTokens = this.prefixTokens() + applied.view.messages.reduce((a, m) => a + tokensOf(m), 0);
    return { turns: Math.max(1, turns), summarised: !!pinned };
  }

  /**
   * Pinned facts for turns about to be dropped, from a standalone request that carries only those turns (cut to
   * fit half the budget) and the compaction instruction. Undefined when it failed, stalled or wrote no JSON: the
   * turns are then dropped without a summary, which never ends the turn. An abort still stops it.
   */
  private async summariseTurns(
    gone: readonly Message[],
    previous: PinnedFacts,
    signal?: AbortSignal,
  ): Promise<PinnedFacts | undefined> {
    if (this.sideRequestHold > 0) return undefined;
    const raw = await this.standaloneSummary(gone, previous, signal);
    return raw === undefined ? undefined : parsePinned(raw);
  }

  /** The reply to a request for pinned facts that carries only `turns`, as text cut to fit half the budget. */
  private standaloneSummary(
    turns: readonly Message[],
    previous: PinnedFacts,
    signal?: AbortSignal,
  ): Promise<string | undefined> {
    const text = renderTurns(turns, Math.floor(this.contextBudget * 0.5), (t) => this.textTokens(t));
    return this.standaloneJson(droppedTurnsRequest(text, previous), {
      format: PINNED_SCHEMA,
      maxTokens: 2048,
      signal,
    });
  }

  /**
   * Replace tool output older than the last `keep` results (and at least 200 tokens) with a model-written digest:
   * the facts it holds stay in context at a fraction of the size. An output whose digest did not come back gets the
   * one-line removal note instead. Returns tokens freed (0 when there was nothing to compact, or the conversation
   * changed while the digests were written, which leaves it as it is).
   */
  async trimToolOutput(keep = 1, signal?: AbortSignal): Promise<number> {
    const asked = this.conversation.view;
    const before = this.promptTokens();
    const reasoning = this.carriedChars();
    const at = this.trimmable(asked.messages, keep);
    if (!at.length) return 0;
    const digests = await this.digestOutputs(asked.messages, at, signal);
    // Counted without headroom, as promptTokens counts what it is taken from.
    const size = (t: string) => this.textTokens(t, 0);
    const { messages, freed } = withDigests(asked.messages, at, digests, 'to free context', size, this.model);
    const applied = this.conversation.apply({ kind: 'rewrite', basis: asked.generation, map: () => messages });
    if (!applied.ok) return 0;
    const { length } = applied.view.messages;
    // The reasoning after a removed output goes with it (countedTokens): `before` still has it.
    this.counted = { tokens: Math.max(0, before - freed), messages: length, model: this.model, reasoning };
    return freed;
  }

  /** The tool results trimToolOutput replaces when it keeps the newest `keep`. */
  private trimmable(messages: readonly Message[], keep: number): number[] {
    return oldToolOutput(messages, { keep, big: (m) => this.textTokens(asSent(m, this.model).content) >= 200 });
  }

  /**
   * Digests of the tool results at `indexes`, by index, from standalone requests on this session's own model (it is
   * loaded; the fast model may swap models on local hardware). Batched so each request fits in under half the
   * budget. The first batch that fails, stalls or is cut off ends the run: the server that failed it would likely
   * fail the rest, and each costs up to the stall limit. Its outputs and the rest get no digest, and none is asked
   * for while the hold that failure starts lasts (sideRequestHold). An abort throws.
   */
  private async digestOutputs(
    messages: readonly Message[],
    indexes: readonly number[],
    signal?: AbortSignal,
  ): Promise<Map<number, string>> {
    if (this.sideRequestHold > 0) return new Map();
    const tokens = (t: string) => this.textTokens(t);
    const batches = digestBatches(digestItems(messages, indexes), Math.floor(this.contextBudget * 0.4), tokens);
    const digests = new Map<number, string>();
    for (const batch of batches) {
      const raw = await this.standaloneJson(digestRequest(batch), {
        format: DIGEST_SCHEMA,
        maxTokens: Math.min(4096, 400 + 300 * batch.length),
        signal,
      });
      if (raw === undefined) break;
      for (const [id, digest] of parseDigests(raw, new Set(batch.map((b) => b.id)))) digests.set(id, digest);
    }
    return digests;
  }

  /**
   * A standalone request (see standalone()) recorded as compaction. It is optional, so a failure of any kind is no
   * answer (undefined): only an abort is thrown.
   */
  private async standaloneJson(
    messages: Message[],
    o: { format: object; maxTokens: number; signal?: AbortSignal },
  ): Promise<string | undefined> {
    const source = {
      config: this.config,
      model: this.model,
      recorder: this.recorder,
      stallSec: this.config.watchdog.requestSec,
      holdsMoney: this.holdsMoney,
      carries: this.carries(),
    };
    const prevStep = this.nextStep;
    this.nextStep = 'compaction';
    let raw: string | undefined;
    try {
      raw = await standalone(source, messages, o);
    } catch (e) {
      if (o.signal?.aborted) throw e;
    } finally {
      this.nextStep = prevStep;
    }
    if (raw === undefined) this.sideRequestHold = this.config.compaction.cooldownSteps;
    return raw;
  }

  /**
   * Turn-loop steps left before digests and dropped-turn summaries are asked for again, after one failed or stalled.
   * Near full, the trim runs at every step that has new old output, and a server that stalls would cost the stall
   * limit each time; meanwhile old output gets the removal note and old turns are dropped as they are.
   */
  private sideRequestHold = 0;

  /**
   * Compact the conversation down to about `compaction.target` of the budget. The summary is requested as a
   * continuation of the current conversation on the same model — its whole prefix is a cache hit, only the
   * summary itself is decoded — as structured facts that are pinned and carried forward verbatim. The latest
   * turns stay as they are; older tool output in them is replaced by digests, asked for after the summary so the
   * summary is still a cache hit. A summary that stalls or is cut off leaves the history untouched and reports
   * 'unfinished', so a manual /compact can say so rather than "nothing to compact".
   *
   * It works on a conversation that is over the window too (summaryReply), and leaves one that fits. `tell` gets
   * notices for the user on the way, such as a server's real window. `budget` sizes the result for another model's
   * window (before handing the turn to the heavy model).
   */
  async compact(signal?: AbortSignal, o: CompactOptions = {}): Promise<CompactOutcome> {
    try {
      return await this.compactInTurn(signal, o);
    } finally {
      this.guessedWindow = undefined;
    }
  }

  /** compact() for a turn, whose step still needs what a refusal taught it about the window. */
  private async compactInTurn(signal?: AbortSignal, o: CompactOptions = {}): Promise<CompactOutcome> {
    if (!this.compactionPlan(o.budget)) return 'nothing';
    // A summary's request carries the pictures too, and /compact can be the first one after a switch of model.
    for await (const ev of this.leaveOutUnseenPictures(signal)) if (ev.type === 'notice') o.tell?.(ev.text);
    const asked = this.conversation.view;
    const plan = this.compactionPlan(o.budget);
    if (!plan) return 'nothing';
    const { cut, older, allowance } = plan;
    // The cooldown starts only with a summary that was made: a /compact that was stopped or failed changed nothing,
    // so it must not hold off the next automatic one. The turn loop starts it after a failed automatic attempt.
    const tokensOf = this.pictureSizer();
    const raw = await this.summaryReply(asked, cut, signal, o.tell);
    // A front end may have cut or added to the conversation while the summary was out (/compact from one client, a
    // delete from another). The summary then describes messages that are gone and `cut` points at the wrong place,
    // so nothing is kept from it: no summary, no pinned facts.
    if (this.conversation.view.generation !== asked.generation) return 'changed';
    // The server stalled or cut the reply off; the turn loop's cooldown keeps it from retrying every step.
    if (raw === undefined) return 'unfinished';
    const facts = parsePinned(raw);
    if (!facts && !raw.trim()) return 'unfinished';
    const pinned = mergePinned(
      asked.pinned,
      facts ?? { task: '', constraints: [], decisions: [], files: [], progress: raw.trim().slice(0, 2000) },
    );
    // The older tool output becomes digests first, so keptTurns finds them small and keeps them. A client may cut the
    // conversation while they are written: then nothing changes.
    let basis = asked.generation;
    if (older.length) {
      const digests = await this.digestOutputs(asked.messages, older, signal);
      const tokens = (t: string) => this.textTokens(t);
      const { messages } = withDigests(asked.messages, older, digests, 'during compaction', tokens, this.model);
      const rewritten = this.conversation.apply({ kind: 'rewrite', basis, map: () => messages });
      if (!rewritten.ok) return 'changed';
      basis = rewritten.view.generation;
    }
    const applied = this.conversation.apply({ kind: 'compact', basis, cut, pinned, tokensOf });
    if (!applied.ok) return 'changed';
    const kept = (v: { messages: readonly Message[] }) => v.messages.reduce((a, m) => a + tokensOf(m), 0);
    const systemTokens = this.prefixTokens();
    // Compacted from here on, whatever happens to the trim below (it asks the model for digests, and can be stopped):
    // the cooldown and the new size must hold, or the next step would summarise again at once.
    this.sinceCompaction = 0;
    this.lastPromptTokens = systemTokens + kept(applied.view);
    // Still over the target (one huge turn)? Keep only the newest tool result in full.
    if (kept(applied.view) > allowance) {
      await this.trimToolOutput(1, signal);
      this.lastPromptTokens = systemTokens + kept(this.conversation.view);
    }
    return 'compacted';
  }

  /**
   * messageSizer with the pictures a message carries, for what a compaction keeps and takes out: left out of the size, a
   * conversation full of them had nothing to take out and was sent past the window. Only the server knows what one
   * takes, so it is what the server counted above the words, shared among them; 0 when it has counted nothing.
   */
  private pictureSizer(): (m: StoredMessage) => number {
    const sizeOf = this.messageSizer();
    const sent = (m: StoredMessage) => (m.picturesLeftOut ? 0 : (m.images?.length ?? 0));
    const counted = this.conversation.view.messages.slice(0, this.counted.messages);
    const pictures = counted.reduce((n, m) => n + sent(m), 0);
    if (!pictures || !this.lastPromptTokens) return sizeOf;
    const inWords = this.requestSizer(0);
    const words = this.prefixTokens(0) + counted.reduce((n, m) => n + inWords(m), 0);
    const each = Math.max(0, this.lastPromptTokens - words) / pictures;
    return (m) => sizeOf(m) + Math.ceil(sent(m) * each);
  }

  /** Whether /compact would find nothing to take out as the conversation is now. Looking changes nothing. */
  get nothingToCompact(): boolean {
    return this.compactionPlan() === undefined;
  }

  /**
   * What a compaction for `budget` would take out: the turns before `cut`, which don't fit `allowance` tokens, and the
   * `older` tool output of the kept ones. Undefined when everything would stay as it is (a chat that fits, a latest
   * turn with nothing old in it): a summary would only make the conversation longer. Looking doesn't freeze the prefix.
   */
  private compactionPlan(budget?: number): { cut: number; older: number[]; allowance: number } | undefined {
    const { messages } = this.conversation.view;
    if (!messages.some((m) => m.role === 'user')) return undefined;
    const { system } = this.prefix ?? this.buildPrefix().prefix;
    const tokensOf = this.pictureSizer();
    const room = budget ?? this.contextBudget;
    // Keep whole turns from the end while they fit in the target (minus room for the summary).
    const allowance = Math.max(
      512,
      Math.floor(room * this.config.compaction.target) - estimateTokens(system, { model: this.model }) - SUMMARY_SIZE,
    );
    const cut = keepFrom(messages, allowance, tokensOf);
    const older = oldToolOutput(messages, { from: cut, keep: 3, big: (m) => tokensOf(m) > 300 });
    const plan = { cut, older, allowance };
    if (cut > 0 || older.length || this.overWindow) return plan;
    // Over the target with nothing else to take, compact() still replaces all but the newest tool output, and the
    // summary takes the place of the reasoning that goes along. The server reads all of it anew after that, so it has to
    // last: a real share of the window goes, and what stays is that much below where the next compaction starts.
    const size = messages.reduce((a, m) => a + tokensOf(m), 0);
    const reasoning = this.reasoningSize;
    const least = reasoningWorthRoom(room);
    const lasts = this.prefixTokens() + size + SUMMARY_SIZE + least <= room * this.config.compaction.trigger;
    if (reasoning > least && lasts && size + reasoning > allowance) return plan;
    return size > allowance && this.trimmable(messages, 1).length ? plan : undefined;
  }

  /**
   * The model's summary of the conversation in `asked`, whose first `cut` messages are about to go: as a continuation
   * of as much of it as fits (summarisable), which is a cache hit, else from a standalone request with those messages
   * as text (all of them when none goes: one turn fills the window by itself). A server that refuses the continuation
   * as too long has a smaller window or a higher count than quail thought, so the next shorter one is asked for.
   */
  private async summaryReply(
    asked: View,
    cut: number,
    signal?: AbortSignal,
    tell?: (notice: string) => void,
  ): Promise<string | undefined> {
    for (let history = this.summarisable(); history; history = this.summarisable()) {
      try {
        return await this.continuation(compactionPrompt(asked.pinned), {
          step: 'compaction',
          format: PINNED_SCHEMA,
          maxTokens: 2048,
          history,
          signal,
        });
      } catch (e) {
        const refused = overflowOf(e);
        if (!refused || signal?.aborted) throw e;
        // Changed meanwhile: compact() sees that too, and says so.
        if (this.conversation.view.generation !== asked.generation) return undefined;
        const smaller = this.noteOverflow(refused, history.length);
        if (smaller) tell?.(smaller);
      }
    }
    return this.standaloneSummary(asked.messages.slice(0, cut || undefined), asked.pinned, signal);
  }

  /**
   * A summary the turn asks for on its own. It is optional, so it never ends the turn: a provider error (a 429 or 500
   * a main step would retry, a timeout, a bad request) becomes a notice and the history stays as it was. Either way a
   * summary that did not come back waits out the cooldown, so a failing server isn't asked at every step. An abort
   * still stops the turn. A /compact the owner types calls compact() directly and shows the error.
   */
  private async *compactAutomatically(signal?: AbortSignal, budget?: number): AsyncGenerator<AgentEvent> {
    const before = this.promptTokens() / this.contextBudget;
    const notices: string[] = [];
    let outcome: CompactOutcome | undefined;
    try {
      outcome = await this.compactInTurn(signal, { budget, tell: (text) => notices.push(text) });
      if (outcome === 'compacted') yield { type: 'compacted', before };
    } catch (e) {
      if (signal?.aborted) throw e;
      const why = e instanceof Error ? e.message : String(e);
      yield { type: 'notice', text: `The summary failed (${why}), so the conversation is unchanged.`, tone: 'info' };
    }
    for (const text of notices) yield { type: 'notice', text };
    if (outcome !== 'compacted') this.sinceCompaction = 0; // compact() has started it otherwise
  }

  /**
   * Cut the conversation back to its first `count` messages (/retry, /edit, /delete, /rewind) and bring everything
   * that points into it into line, so the next request and the saved copy describe the same conversation:
   *
   * - The request stays a prefix of the old one: nothing before the cut is touched.
   * - A title taken from a dropped first message is taken again from what is left; a title from /rename is kept.
   * - Checkpoints of dropped turns are kept, so /rewind can still put their files back, but they now point at the
   *   cut: left pointing past it, a later /rewind would truncate a regrown conversation in the middle of a turn.
   * - The plan goes when a dropped turn wrote or ticked it: its steps describe work the model can no longer see.
   * - The context count goes to 0 until the next reply is measured, as after /clear: it is the server's measurement
   *   (docs/desktop/helper.md), and an estimate here would read about a fifth high on a client's meter.
   * - The saved copy is rewritten. With nothing left the saved conversation is removed, as a new one is not saved
   *   before its first message; one that still has a compaction summary is kept, empty, with the summary, and so
   *   is one whose first message is about to be sent again (`resending`: /retry, /edit), which keeps its row, id
   *   and creation time.
   *
   * The conversation forgets its memos (the reminder, the git status), so the next message carries them again. What
   * the conversation has read (the egress taint and the label) is kept: a dropped turn may have shaped what is left. The
   * files dropped turns changed are not touched; the caller says so. This is the one place a cut is applied with all
   * this, so every front end calls it rather than applying a cut itself.
   */
  cutTo(count: number, o: { resending?: boolean } = {}) {
    this.cutShort = undefined;
    const derivedTitle = this.title !== null && this.title === titleFrom(this.conversation.view.messages);
    const applied = this.conversation.apply({ kind: 'cut', count });
    if (!applied.ok) return;
    const { view, dropped } = applied;
    if (touchedPlan(dropped)) this.plan = [];
    if (derivedTitle) this.title = titleFrom(view.messages);
    const end = view.position();
    this.history.cut(end);
    if (this.textHeldBack !== undefined && end <= this.textHeldBack) this.textHeldBack = undefined;
    this.lastPromptTokens = 0;
    if (this.ephemeral) return;
    if (view.messages.length || view.summary || o.resending) return this.store();
    this.removeSaved();
  }

  /**
   * What of the owner's private data in this conversation makes a call that sends `out` ask first, as a phrase after
   * "this conversation" (labels.ts); undefined when nothing does. Without `out`, one that could send it anywhere.
   */
  privateTaint(out: Outgoing = ANYWHERE): string | undefined {
    return this.policy.privateTaint(out);
  }

  private needsApproval(
    t: ToolDef,
    args: Record<string, unknown>,
    risk: Risk,
    // Given whole or not at all: a call that was judged and has no egress must not be judged again (ToolRunner.judge).
    { egress, recovered = false }: { egress: Egress | undefined; recovered?: boolean } = {
      egress: this.policy.callEgress(t, args),
    },
  ): Approval {
    return approvalFor(t, args, risk, {
      recovered,
      rules: this.settings.rules,
      cwd: this.cwd,
      ctx: this.ctx(new AbortController().signal),
      auto: this.auto,
      allowed: this.allowed,
      autoApproveNetwork: this.config.autoApproveNetwork,
      egress,
      egressOffline: egress ? this.policy.canRunOffline() : undefined,
      privateTaint: this.privateTaint(),
    });
  }

  /**
   * Whether a deny rule covers the part the 3D viewer has open, or the file of a saved part it failed to reopen
   * (Viewer3d.lastPath, whose notice names it), judged exactly as a view3d call on that file is (approvalFor through
   * needsApproval). Then nothing derived from the part may reach the model or a client: not the <context> lines, not
   * the scene, not the mesh.
   */
  viewerDenied(): boolean {
    const path = this.viewer3d?.path ?? this.viewer3d?.lastPath;
    if (path === undefined) return false;
    const judged: ToolDef = { ...view3dTool, ruleTarget: () => path };
    return this.needsApproval(judged, { action: 'info' }, 'safe').deny !== undefined;
  }

  /**
   * What the conversation, with `next` after it, says stands on each line of the file at real path `abs`, as this model
   * gets it: a long message can have parts left out for its window.
   */
  private knownLines(abs: string, next: StoredMessage[] = []): KnownLines {
    const sent = this.conversation.view.messages.map((m) => asSent(m, this.model));
    return knownLines(abs, [...sent, ...next], this.cwd, this.callable());
  }

  /** What a request made for this conversation may hold of the owner's data (ChatOptions.carries). */
  carries(): Carried {
    return carriedBy(this.labels.label, !!this.background, sharedKinds(this.config));
  }

  /**
   * Whether the model this conversation is on may be shown this kind of the owner's data (src/llm/share.ts), as far as
   * its server has said where it runs: runToolCalls asks that before a tool goes by it.
   */
  private mayRead(kind: DataKind): boolean {
    const here = surelyHere(this.config.host, this.model);
    return mayGet(here, { background: !!this.background, shared: sharedKinds(this.config) }, kind);
  }

  /** The context tools run with. `approved` is what the user just approved this call to read (see readBlocked). */
  private ctx(signal: AbortSignal, approved: ApprovedReads = {}): ToolContext {
    const { path, files } = approved;
    // A file of a list was approved as the file it was then, by its real path, and not whatever its name leads to now.
    const approvedAs = (abs: string) => (files?.includes(realTarget(abs) ?? '') ? abs : path);
    return {
      cwd: this.cwd,
      config: this.config,
      signal,
      model: this.model,
      conversation: this.history.conversation,
      planMode: this.planMode,
      plan: this.plan,
      setPlan: (p) => (this.plan = p),
      readBlocked: (tool, abs) => readBlocked(this.settings.rules, tool, abs, this.cwd, approvedAs(abs)),
      approvedFiles: files,
      askExpert: (model, question, named) => this.askExpert(model, question, named, signal),
      expertSends: (model, question, named) => this.requestToExpert(model, question, named).sent,
      expertQuestionsLeft: Math.max(0, EXPERT_QUESTIONS - this.expertQuestions),
      canSeeImages: () => modelSeesImages(this.config.host, this.model),
      viewer3d: this.viewer3d,
      mockups: this.mockups,
      openable: this.openable,
      hasRead: this.labels.label,
      background: this.background,
      carries: () => this.carries(),
      mayRead: (kind) => this.mayRead(kind),
      drawsCards: this.tellsOfCards,
      paidFor: (on, cost, model) => this.paidFor(on, cost, model),
      holdsMoney: this.holdsMoney,
      money: { refusal: () => this.moneyRefusal(signal), hold: () => this.holdMoney() },
      // Without checkpoints nothing can bring a deleted file back, so `rm -rf` keeps asking (see classifyCommand).
      deleteRecoverable: this.history.deleteRecoverable,
      inContext: (tool, output) =>
        heldInContext(this.conversation.view.messages, tool, normalizeText(output), this.model),
      firstUnseenLine: (abs, text) => firstUnseenLine(text, this.knownLines(abs)),
      // Asked for the model's next reply, before which it has read what the calls of this one answered.
      showsMore: (abs, answer) =>
        showsMore(normalizeText(answer), this.knownLines(abs, [{ role: 'assistant', content: '' }])),
      fits: (text, place) => (place === 'answer' ? this.fitsAnswer(text) : this.fitsAfterCompaction(text)),
    };
  }

  /** Why this turn may not read the money records, in words for the model; undefined when it may. */
  private async moneyRefusal(signal: AbortSignal): Promise<string | undefined> {
    if (this.turn.atThisMac !== true)
      return 'Money records can only be asked about in the Quail app or the terminal on the Mac they are on. Tell the user that.';
    const { host } = this.config;
    const model = routeModel(this.config, this.model);
    // As the next request asks it (chatStream): with an easier question here, that one would refuse what was read.
    if (await runsOnThisMac(host, model, signal)) return undefined;
    const why = runsHere(host, model)
      ? 'the server of this one has not said that it runs the model itself'
      : 'this one is hosted';
    return `Questions about money need a model on this Mac, and ${why}. Nothing was read. Tell the user to pick a local model and ask again.`;
  }

  /** From here on the conversation holds money records. Saved at once: a quail that is killed must not forget it. */
  private holdMoney() {
    this.egress.holdMoney();
    this.save();
  }

  /**
   * Tools the model may call right now: plan mode hides the ones that change things, and shows exit_plan, which is
   * hidden everywhere else (ToolTraits.planMode; a tool without traits is hidden there).
   */
  visibleTools(): ToolDef[] {
    if (this.planMode) return this.tools.filter((t) => traitsOf(t).planMode !== 'hidden');
    return this.tools.filter((t) => traitsOf(t).planMode !== 'only');
  }

  /**
   * Short reminders appended to the latest message, where they stay (writeReminder): plan mode, the plan, finished
   * jobs. The plan is left out while `showPlan` is false (just after a plan call, whose result shows it); the other
   * parts always go.
   */
  private reminder(showPlan: boolean): string {
    const parts: string[] = [];
    if (this.planMode)
      parts.push(
        "PLAN MODE (read-only): investigate with the read and search tools — don't change files or run commands that change anything. When you understand the task, call exit_plan with a short numbered plan. If the user only asked a question, just answer it.",
      );
    else if (showPlan && this.plan.length && this.plan.some((p) => p.status !== 'done'))
      parts.push(`Your plan (update it with the plan tool as you go):\n${renderPlan(this.plan)}`);
    // Not a subagent: it shares its parent's folder, and a notice taken there is used up in a conversation that never
    // started the job, so the parent would not hear that its server died (#194). It is told after the task instead.
    if (isProjectMode(this.mode) && !this.ephemeral) parts.push(...takeJobNotices(this.cwd));
    // Code mode states the date once, in its first message's project block, and work mode in the frozen system prompt:
    // stale in a session running past midnight. Ask and chat give the date and time with each message.
    if (isProjectMode(this.mode) && this.prefix && this.prefixDate && todayString() !== this.prefixDate)
      parts.push(`Today is now ${todayString()}.`);
    // A plan step can name the tag, and a block that is closed early is not taken off again (withoutReminder).
    const text = parts.join('\n\n').replace(/<(\/?reminder)>/g, '[$1]');
    return text ? `<reminder>\n${text}\n</reminder>` : '';
  }

  /** Counts what a request to `model` cost that the running turn made beside its replies (RequestRecorder.paidFor). */
  paidFor(on: SpentOn, cost: RequestCost, model: string) {
    this.recorder.paidFor(on, cost, model);
  }

  /** The request that puts a question with these files to the heavy model `model`, cut to the room it has there. */
  private requestToExpert(model: string, question: string, files: readonly ExpertFile[]): ExpertRequest {
    const budget = Math.min(EXPERT_TOKENS, Math.floor(this.budgetFor(model) / 2));
    return expertRequest(question, files, budget, (t) => estimateTokens(t, { model }));
  }

  /**
   * Put the model's own question to the heavy model (ask_expert). A request that stands apart from the conversation, as
   * a consult is, and counted as one: what it cost goes to the turn as advice, also when it fails or is stopped. The
   * tool says which `model`, the one the owner was shown, since [models] heavy may be another by now.
   */
  private async askExpert(
    model: string,
    question: string,
    files: readonly ExpertFile[],
    signal: AbortSignal,
  ): Promise<ExpertAnswer> {
    this.expertQuestions++;
    const { messages, leftOut } = this.requestToExpert(model, question, files);
    const level = savedLevel(this.config, model);
    const prevStep = this.nextStep;
    this.nextStep = 'consult';
    try {
      const reply = await standaloneAnswer(
        {
          config: this.config,
          model,
          recorder: this.recorder,
          stallSec: this.config.watchdog.requestSec,
          carries: this.carries(),
          holdsMoney: this.holdsMoney,
        },
        messages,
        { maxTokens: EXPERT_ANSWER_TOKENS, signal, think: level && thinkOf(level) },
      );
      return { text: reply?.text, cut: reply?.cut ?? false, leftOut };
    } finally {
      this.nextStep = prevStep;
    }
  }

  /** Run a subagent (the task tool) to completion and return its report. */
  private async runAgent(
    name: string,
    task: string,
    signal: AbortSignal,
    progress: (t: string) => void,
    notice: (t: string) => void,
    approve: (r: ApprovalRequest) => Promise<ApprovalAnswer>,
    interactive?: boolean,
    tell?: (notice: string) => void,
  ): Promise<ToolResult> {
    await this.learnWhereModelsRun(signal);
    const child = this.makeAgent?.(this, name);
    if (!child) return { output: `Could not start the ${name} agent.`, isError: true };
    if (child.kept && !signal.aborted) tell?.(child.kept);
    const leaves = (label: Label) => {
      const held = this.labels.toSave;
      this.labels.note(label);
      // What it leaves is on the disk at once, and this step is saved only when the subagent is done, minutes later.
      if (this.labels.toSave !== held) this.save();
    };
    const o = { name, task, parentModel: this.model, signal, progress, notice, approve, interactive, leaves };
    try {
      return await runSubagent(child, o);
    } finally {
      // Paid for whatever became of it: one that failed or was stopped too. Its own recorder kept the records.
      this.perf.addCost(child.perf.cost);
      this.spending.add('subagents', child.perf.cost);
      letGoOfModel(child); // the turn that asked for it goes on with its own
    }
  }

  /** A subagent's result as {conclusion, evidence, files}, requested as one more (cached) turn of its conversation. */
  async report(signal?: AbortSignal): Promise<AgentReport | undefined> {
    const raw = await this.continuation(
      '[report] Give your result to the main agent as JSON: conclusion (the direct answer or outcome), evidence (short facts that support it, with path:line where you can), files (paths that matter). Only what you found; no process.',
      { step: 'report', format: REPORT_SCHEMA, maxTokens: 1500, signal },
    );
    return raw === undefined ? undefined : parseReport(raw);
  }

  /**
   * One more turn of this conversation, answered as JSON (see continuation()); `step` labels its telemetry. `history`
   * is the start of the conversation it continues, when that is not all of it.
   */
  private async continuation(
    instruction: string,
    o: {
      step: StepType;
      format: object;
      maxTokens: number;
      history?: readonly StoredMessage[];
      signal?: AbortSignal;
    },
  ): Promise<string | undefined> {
    const source = {
      config: this.config,
      model: this.model,
      prefix: this.frozenPrefix,
      history: this.withoutKeptPictures(o.history ?? this.conversation.view.messages),
      cacheKey: this.id,
      recorder: this.recorder,
      stallSec: this.config.watchdog.requestSec,
      carries: this.carries(),
      holdsMoney: this.holdsMoney,
    };
    const prevStep = this.nextStep;
    this.nextStep = o.step;
    try {
      return await continuation(source, instruction, o);
    } catch (e) {
      return await this.continuationAfterLoss(e, () => continuation(source, instruction, o), o.signal);
    } finally {
      this.nextStep = prevStep;
    }
  }

  /**
   * A continuation whose server could not be reached. Like a main-loop step, a local server quail started is started
   * again and the request is tried once more; otherwise (or if the retry fails too) the answer is undefined, which
   * compaction reports as unfinished and a subagent as no report, so a summary or report never ends the turn on its
   * own. The next main-loop request meets the same server and says what is wrong. Anything else is rethrown.
   */
  private async continuationAfterLoss(
    e: unknown,
    retry: () => Promise<string | undefined>,
    signal?: AbortSignal,
  ): Promise<string | undefined> {
    if (!(e instanceof BackendError) || e.kind !== 'unavailable' || signal?.aborted) throw e;
    const server = restartableServer(this.config, this.model);
    if (!server) return undefined;
    try {
      await server.restart(e, signal);
      return await retry();
    } catch (again) {
      if (signal?.aborted) throw again;
      return undefined;
    }
  }

  /** A request's estimated size, and how much of it the server has to read before the first token. */
  private requestEvent(req: { messages: Message[]; tools?: Tool[] }, own?: SentReasoning): AgentEvent {
    const { fresh, first } = this.recorder.unseen(req.messages);
    const est = (ms: unknown[]) => estimateTokens(JSON.stringify(ms), { model: this.model, headroom: 0 });
    const ownFrom = (start: number) => {
      const details = [...(own ?? [])].flatMap(([at, d]) => (at >= start ? d : []));
      return estimateDetails(this.model, details, { headroom: 0 });
    };
    return {
      type: 'request',
      promptTokens: est(req.messages) + ownFrom(0) + est(req.tools ?? []),
      newTokens: est(fresh) + ownFrom(req.messages.length - fresh.length) + (first ? est(req.tools ?? []) : 0),
    };
  }

  /** Show a plan for approval; on yes, leave plan mode (and maybe enter auto) with the plan's steps. */
  private async *approvePlan(
    plan: string,
    approve: (r: ApprovalRequest) => Promise<ApprovalAnswer>,
  ): AsyncGenerator<AgentEvent, { outcome: 'approved' | 'rejected' | 'feedback'; feedback?: string }> {
    const tool = this.tools.find((t) => t.name === 'exit_plan') ?? exitPlanTool;
    const answer = await approve({ tool, label: 'plan', args: { plan }, risk: 'safe', preview: plan });
    if (answer === 'no') return { outcome: 'rejected' };
    if (typeof answer === 'object')
      return { outcome: 'feedback', feedback: 'feedback' in answer ? answer.feedback : '' };
    this.planMode = false;
    if (answer === 'always') this.auto = true;
    const steps = stepsFromText(plan);
    if (steps.length) {
      steps[0].status = 'in_progress';
      this.plan = steps;
      yield { type: 'plan', steps };
    }
    yield { type: 'mode', planMode: false, auto: this.auto };
    return { outcome: 'approved' };
  }

  /**
   * Run one user turn: model → tools → model … until the model answers without tool calls. However the turn ends
   * (answered, failed, interrupted, blocked by a hook), the checkpoint taken before it is settled: what the turn's
   * tool calls changed is noted as quail's, so a later /rewind or /retry can tell it from changes made outside
   * quail. It is done here, not by each front end, so the terminal, the hub and headless runs cannot differ.
   */
  async *run(input: string, opts: MessageOptions): AsyncGenerator<AgentEvent> {
    this.unsent = true;
    this.heldBack = false;
    this.spending = new TurnSpending(); // a /compact before the turn is no part of what it costs
    try {
      for await (const ev of this.turnEvents(input, opts)) {
        yield* this.spending.events();
        yield ev;
      }
    } finally {
      this.arriving = undefined;
      restModel(this);
      void this.history.endTurn();
      // Last, so a consumer that stops reading here skips nothing else.
      yield* this.spending.events();
    }
  }

  /**
   * `why` a message is refused, as the owner is told. When the last turn ended for that message, nothing carries its work
   * on, and the same notice says so, once. A front end asks this when it refuses the message itself.
   */
  sayRefused(why: string): string {
    const { cutShort } = this;
    this.cutShort = undefined;
    return cutShort ? withWorkCutShort(why) : why;
  }

  /**
   * Whether the turn ends here, between two steps, for a message the owner sent in. Only after tool results: a user
   * message after one of quail's own (a check, advice) would be two in a row, which some chat templates refuse.
   */
  private endsForMessage(state: TurnState, { signal, steering }: TurnOptions): boolean {
    if (signal.aborted || this.conversation.view.messages.at(-1)?.role !== 'tool' || !steering?.take()) return false;
    const from = state.handedOverFrom;
    this.cutShort = from === undefined ? {} : { handover: { from, to: this.model } };
    return true;
  }

  /** Notes what an automatic search found, and gives its event as others may have it: without the label. */
  private noteFound(end: Extract<AgentEvent, { type: 'tool_end' }>): AgentEvent {
    const { brings, ...result } = end.result;
    this.openable.add(result.sources?.map((s) => s.url) ?? []);
    if (brings) this.labels.note(brings);
    return { ...end, result };
  }

  private async *turnEvents(input: string, opts: MessageOptions): AsyncGenerator<AgentEvent> {
    if (!opts.steers) this.cutShort = undefined;
    this.retrySettings();
    if (this.settingsNotice) yield this.settingsNotice;
    this.settingsNotice = undefined;
    // A finished plan belongs to the previous task.
    if (this.plan.length && this.plan.every((p) => p.status === 'done')) this.plan = [];
    // First, since what the model may be sent depends on it.
    if (opts.brings) this.labels.note(opts.brings);
    const held = await this.secretHeldBack(opts.signal);
    if (held) {
      this.heldBack = true;
      yield { type: 'notice', text: this.sayRefused(held), ends: true };
      return;
    }
    this.turn = { ...(opts.spoken && { spoken: true }), ...(opts.atThisMac && { atThisMac: true }) };
    this.expertQuestions = 0;
    this.stoppedBy = undefined;
    this.serverGaveUp = false;
    // Before anything else reads the message, as the model does that plans a web search for it: a hook may refuse it.
    const { outcome: h, stopped } = opts.hooked ?? (await this.promptHook(input, opts.signal));
    if (stopped) {
      yield { type: 'notice', text: STOPPED_BEFORE_HOOK, ends: true };
      return;
    }
    this.unsent = false;
    for (const w of h?.warnings ?? []) yield { type: 'notice', text: w };
    if (h?.block) {
      const why = this.background
        ? `A UserPromptSubmit hook blocked this message. ${SEE_HOOKS}`
        : blockedByHook(h.block);
      yield { type: 'notice', text: this.sayRefused(why) };
      return;
    }
    this.arriving = ownersMessage(input, opts);
    if (!opts.brings) this.labels.note(labelOfMessage(input, opts));
    // What the owner wrote, not what came with it: a briefing holds invitations, which anyone can send.
    this.openable.add(addressesGiven(this.arriving));
    // Which model the turn runs on is settled first, with the message at hand: only that one's server is made ready.
    const { handover } = this.cutShort ?? {};
    this.cutShort = undefined;
    const leftPinned = yield* this.leavesPinned(opts);
    this.model = routeModel(this.config, this.model); // /model may have picked a name the profile routes
    const startModel = this.model;
    const { awayFrom } = this;
    // Not when this turn starts on another model than the heavy one took the work from (a command's own).
    const hasWork = handover?.from === startModel ? handover.to : undefined;
    const heavy = hasWork !== undefined && (yield* this.mayHaveMessage(hasWork, opts.signal)) ? hasWork : undefined;
    await this.learnContextWindows(opts.signal);
    const runsOn = heavy ?? startModel;
    const startMs = yield* this.prepareServer(runsOn, opts.signal);
    this.turns++;
    this.nextStep = 'user';
    // beforeTurn notes here what its `extra` tells (the git status); it is recorded with the message that carries it.
    this.turnTells = {};
    // Before beforeTurn, whose search decision is a use of the model too.
    const prevUse = this.lastUseOf(runsOn);

    let extra: string | undefined;
    if (this.beforeTurn) {
      const gen = this.beforeTurn(this, input, opts.signal, turnWords(input, opts), runsOn);
      for (;;) {
        const r = await gen.next();
        if (r.done) {
          extra = r.value;
          break;
        }
        yield r.value.type === 'tool_end' ? this.noteFound(r.value) : r.value;
      }
    }

    // Said aloud in Talk mode: the message's own <context> asks for a spoken answer (never the cached prefix).
    if (opts.spoken) extra = withSpokenContext(extra);
    if (opts.steers) extra = withSteerContext(extra);
    if (hasInputBlock(opts.ownWords)) extra = withPipedNote(extra);

    if (h?.context.length)
      extra = [extra, `<hook_context>\n${h.context.join('\n')}\n</hook_context>`].filter(Boolean).join('\n\n');

    const provider = this.newToProvider();
    if (provider) yield { type: 'notice', text: sentToProvider(this.model, provider, this.ownModel), tone: 'info' };

    // The conversation puts the compaction summary in front when no message carries it any more.
    const userMsg = ownersMessage(extra ? `${extra}\n\n${input}` : input, opts);
    if (this.pins) userMsg.pins = this.pins;
    const from = this.conversation.view.position();
    const hadPictures = this.conversation.view.messages.some((m) => m.images?.length);
    this.conversation.apply({ kind: 'append', messages: [userMsg], told: this.turnTells });
    this.arriving = undefined;
    if (opts.waited) this.savedCopy.holds(opts.waited);
    // On disk before the first model call: a turn that is killed (kill -9, a crash) keeps what the user typed.
    this.save();
    const gone = this.goneNotice();
    if (gone) yield gone;
    // After beforeTurn: on the first turn this freezes the system prompt and tool schemas.
    const state = new TurnState(this.callable());
    // This message's own were checked as it was readied. Asked again, a server that never answers holds it twice as long.
    // Those of a message that was to go to a command's model were checked for that one.
    if ((hadPictures || leftPinned) && !heavy) yield* this.leaveOutUnseenPictures(opts.signal);
    if (this.textHeldBack !== undefined) state.sentBack = 'now';
    state.heavyRefused = heavy !== hasWork;
    this.running = { state, from };
    const loadMs = this.turn.loadMs as number | undefined;
    if (loadMs !== undefined || startMs !== undefined) {
      const ms = (startMs ?? 0) + (loadMs ?? 0);
      state.earlierLoad = { model: runsOn, ms, prevUse, serverStarted: startMs !== undefined };
    }

    try {
      if (heavy) yield* this.stayOn(heavy, state, opts.signal);
      // A request that failed and is made again is no step of the model's: each kind of retry has its own limit.
      let retries = 0;
      for (let step = 0; step - retries < this.config.maxSteps; step++) {
        // Not while a plan is made, when nothing can be put right: at the step after it was approved.
        if (!this.planMode) this.takeOver(state);
        yield* this.makeRoom(state, opts.signal);
        this.sinceCompaction++;
        if (this.sideRequestHold > 0) this.sideRequestHold--;

        state.partial = '';
        this.writeReminder(state.planReminderDue(step));
        const answered = yield* this.requestStep(state, step, opts);
        if (answered === 'stop') return;
        if (answered === 'retry') {
          retries++;
          continue;
        }
        const assistant = answered.reply;
        const calls = assistant?.tool_calls ?? [];
        if (!calls.length) {
          if ((yield* this.finishStep(assistant, state, opts)) === 'done') {
            // An event, not a history message: the stored answer is what the model wrote, and the prefix stays put.
            const { hitLimit, stoppedBy } = answered;
            if (hitLimit && (assistant?.content.trim() || state.leftOutCall))
              yield this.stopped('cut-off', this.cutOffAnswerNotice(answered.stop));
            if (stoppedBy && (assistant?.content.trim() || state.leftOutCall))
              yield this.stopped('cut-off', stoppedAnswerNotice(this.model, stoppedBy, !this.background), {
                serverGaveUp: stoppedBy === 'error',
              });
            return;
          }
          state.refused.reset(); // the model has been told something new: what the owner or a check said
          continue;
        }

        const callable = this.callable();
        const ranTask = callsRunAgent(calls, callable);
        if ((yield* this.runToolCalls(calls, state, opts, answered.cutOffAt, answered.salvaged)) === 'stop') {
          // Tool calls stop a turn for two reasons: an interrupt, or a no to what one of them asked.
          if (!opts.signal.aborted) this.stoppedBy = 'needs-approval';
          return;
        }
        if (calls.some((c) => toolAsked(c, callable) === planTool.name)) state.planCalledAt = step;
        state.endStep();
        const unsaved = this.saveAndReport();
        if (unsaved) yield unsaved;
        if (opts.isOver?.() || this.endsForMessage(state, opts)) return;
        // A handover that was put off for a message which then didn't go in (runToolCalls).
        yield* this.escalate(state, opts.signal);
        const refused = state.refused.endStep(calls.length);
        if (refused) {
          yield this.stopped('refused-calls', refusedStepsNotice(refused, { ...opts, unasked: !!this.background }));
          return;
        }
        // A subagent's requests have since displaced this conversation from the server's cache.
        if (ranTask) state.lastThink = undefined;
        this.nextStep = state.stepFailed ? 'tool_error' : ranTask ? 'resume' : 'tool';
      }
      yield this.stopped('step-limit', this.stepLimitNotice(opts));
    } catch (e) {
      this.undoUnansweredRoom(state); // first: what afterRefusal leaves out has to stay left out
      const refusal = this.afterRefusal(e); // before the tools' pictures are back, since they weren't in this request
      const back = this.giveBackPictures(state);
      throw this.namesCommandFile(back && refusal instanceof BackendError ? withPictureNews(refusal, back) : refusal);
    } finally {
      this.undoUnansweredRoom(state);
      this.giveBackPictures(state);
      this.guessedWindow = undefined;
      this.noteHeldBack();
      this.running = undefined;
      // Never leave an assistant tool call without a result (the next request would be malformed).
      this.add(...danglingResults(this.conversation.view.messages));
      // Record an interrupted reply so the model knows it was cut off (and doesn't resume it unasked).
      if (opts.signal.aborted && this.conversation.view.messages.at(-1)?.role !== 'assistant') {
        // Stamped like every other stored reply, so a reopened conversation shows when it was cut off.
        const cut: StoredMessage = {
          role: 'assistant',
          content: `${state.partial.trim()}\n\n${INTERRUPTED_NOTE}`.trim(),
          at: Date.now(),
        };
        this.add(cut);
      }
      this.leaveOwed(state);
      if (state.escalated && this.config.models.heavy !== startModel) {
        // Give the small model back for the next turn; the heavy one unloads on its short keep_alive.
        this.model = startModel;
      }
      this.awayFrom = awayFrom;
      // Last, so a consumer that stops reading here skips nothing else.
      const unsaved = this.saveAndReport();
      if (unsaved) yield unsaved;
    }
  }

  /**
   * The files that an earlier turn left unchecked (StoredMessage.owes) count as edited by this one, whatever message
   * started it. Once a turn, and only in code mode, which alone has these checks.
   */
  private takeOver(state: TurnState) {
    if (state.owed || this.mode !== 'code') return;
    const owed = owedIn(this.conversation.view.messages);
    if (!owed) return;
    state.owed = owed;
    this.turn.edited ||= owed.verify;
    state.edited ||= owed.finishGate;
    state.uiEdited ||= owed.tryIt;
  }

  /**
   * Notes with the last message which checks the turn leaves to the next: its own when it ended for a message, and else
   * those it had taken over and never came to, as when it was stopped or failed.
   */
  private leaveOwed(state: TurnState) {
    if (this.mode !== 'code') return;
    if (this.cutShort) this.takeOver(state); // one whose plan was approved in its last step hasn't yet
    const left = owedBy(state, !!this.turn.edited);
    const { owed } = state;
    if (this.cutShort) {
      if (owed || left.verify || left.finishGate || left.tryIt) this.conversation.apply({ kind: 'owe', owes: left });
    } else if (owed) this.conversation.apply({ kind: 'owe', owes: { ...owed, verify: owed.verify && left.verify } });
  }

  /**
   * Takes the turn off the model that its command's file names when that one may not have the turn's message. That model
   * was chosen (pinForTurn) before what the message attaches was read, and the message can be the owner's own words, sent
   * into the turn of the command. Returns whether it did, and tells the owner.
   */
  private async *leavesPinned({ signal, steers }: MessageOptions): AsyncGenerator<AgentEvent, boolean> {
    const { model: named, pins, awayFrom: own } = this;
    if (!pins?.model || own === undefined) return false;
    await this.learnWhereModelsRun(signal, named);
    const out = this.sendsOutTo(named, own);
    if (!out) return false;
    this.unpin?.();
    pinForTurn(this, { think: pins.think });
    if (!signal.aborted) yield { type: 'notice', text: keptOn(turnOf(steers), this.model, named, out) };
    return true;
  }

  /**
   * Whether `heavy`, which has the work that the turn's message goes on with, may have that message too: by the rule a
   * handover follows (escalationTarget), with what the message attaches and what that model has read itself counted. It
   * is loaded and has read the conversation, so the work stays with it; if not, the owner is told.
   */
  private async *mayHaveMessage(heavy: string, signal: AbortSignal): AsyncGenerator<AgentEvent, boolean> {
    await this.learnWhereModelsRun(signal, heavy);
    const out = this.sendsOutTo(heavy);
    if (out && !signal.aborted) yield { type: 'notice', text: notSentTo(heavy, out) };
    return !out;
  }

  /**
   * A provider with a start command is started now, and a local/… model stops what quail started for one. `model` has
   * the turn from here on: a scheduled run leaves it alone.
   */
  private async *prepareServer(model: string, signal: AbortSignal): AsyncGenerator<AgentEvent, number | undefined> {
    holdModel(this, model);
    const { prepareModelServer } = await import('../models/providerstart');
    const lines = prepareModelServer(this.config, model, { signal });
    for (;;) {
      const line = await lines.next();
      if (line.done) return line.value;
      yield { type: 'notice', text: line.value };
    }
  }

  /** The turn starts on the heavy model, as one that was handed to it: it can give it back, and does at its end. */
  private async *stayOn(heavy: string, state: TurnState, signal: AbortSignal): AsyncGenerator<AgentEvent> {
    state.escalated = true;
    state.handedOverFrom = this.model;
    this.awayFrom ??= this.model;
    this.model = heavy;
    yield* this.leaveOutUnseenPictures(signal);
  }

  /**
   * Reminders are written into the history (once, when they change) rather than patched onto a copy of the last
   * message: every earlier byte of the request then stays identical turn to turn, so llama.cpp / vLLM / Ollama can
   * reuse their cached prefix instead of re-reading the whole conversation. An unchanged reminder is repeated only
   * once it has drifted well back in the context.
   *
   * It is appended to the newest message, which the server hasn't read yet (the user's message or the step's tool
   * results), so no cached byte changes; test/agent.test.ts checks each request extends the one before. A separate
   * reminder message was considered and rejected: it adds a user turn the local model must make sense of between a
   * tool result and its reply, and every harness-message path (/retry, titles, resume) would have to know it, for
   * no cache gain. Only after a failed request whose retry sees a changed reminder does an already-sent message
   * change, and then only that last message is read again.
   *
   * The plan waits PLAN_REMINDER_GAP steps after a plan call (`showPlan`). While it waits the reminder is empty (or
   * lacks the plan), which forgets the last one like any change, so the plan is written once when the wait ends and
   * then follows the repeat rule above.
   */
  private writeReminder(showPlan: boolean) {
    const note = this.reminder(showPlan);
    const { messages, told } = this.conversation.view;
    if (!messages.length) return;
    const last = told.reminder;
    if (note && (note !== last?.text || messages.length - last.at > 6))
      this.conversation.apply({ kind: 'amendLast', text: `\n\n${note}`, told: { reminder: note } });
    // No reminder now: forget the last one, so the same reminder coming back is written again.
    else if (!note && last) this.conversation.apply({ kind: 'amendLast', text: '', told: { reminder: '' } });
  }

  /**
   * The error a turn ends with. When it may be the server refusing a picture, the picture is left out of every later
   * request, and the error says so. The server read none of the request, so no cached byte changes.
   */
  private afterRefusal(e: unknown): unknown {
    const fault = pictureFault(e);
    const { messages } = this.conversation.view;
    const after = fault && leaveOutAfterRefusal(messages, fault, this.model, answeredBy(messages));
    if (!after) return e;
    this.conversation.apply({ kind: 'rewrite', map: () => after.messages });
    return withPictureNews(e as BackendError, after.says);
  }

  /** Gives back the tools' pictures that the turn went on without and got no answer, and returns what to say of it. */
  private giveBackPictures(state: TurnState): string | undefined {
    const mark = state.triedWithout;
    if (!mark) return undefined;
    state.triedWithout = undefined;
    const { messages, says } = giveBack(this.conversation.view.messages, mark);
    this.conversation.apply({ kind: 'rewrite', map: () => messages });
    return says;
  }

  /**
   * Leaves the conversation's pictures out for a model that can't see them, and gives them back to one that can: a
   * request with one fails, and each carries them all. Asks the model's server, but only when there are any, and takes
   * no answer that isn't there at once: a message without an image never waits long for it, and `signal` ends the wait.
   * Changes sent bytes only after a switch, which has to read the conversation again anyway. The owner is told what was
   * left out. Every way to a request on another model passes here first: a turn, a /compact, a handover and its way back.
   * The size last counted had the pictures in it, so without them the conversation is taken for its words, or it would
   * be compacted for room it doesn't need. The frozen prefix is part of that size, so this comes once it is settled.
   */
  private async *leaveOutUnseenPictures(
    signal: AbortSignal = new AbortController().signal,
  ): AsyncGenerator<AgentEvent> {
    if (!this.conversation.view.messages.some((m) => m.images?.length)) return;
    const { model } = this;
    // Asked first: the answer also tells where an Ollama model runs.
    const sees = await unlessStopped(signal, () => visionAtOnce(this.config.host, model));
    if (signal.aborted) return;
    const notice = this.leaveOutFor(this.pictureReader(model, sees));
    if (notice) yield notice;
  }

  private pictureReader(model: string, sees?: boolean): PictureReader {
    const { host } = this.config;
    const sharing = pictureSharing(this.config, model);
    return { model, sees, here: runsHere(host, model), server: serverOf(host, model), sharing };
  }

  /** Marks the pictures that must not go to that model, and gives the notice when some went before. */
  private leaveOutFor(to: PictureReader): AgentEvent | undefined {
    const { messages } = this.conversation.view;
    const seen = leaveOutUnseen(messages, to);
    this.conversation.apply({ kind: 'rewrite', map: () => seen });
    const text = pictureNotice(messages, seen, to);
    if (!text) return undefined;
    this.lastPromptTokens = Math.min(this.promptTokens(), this.promptEstimate(to.model));
    return { type: 'notice', text };
  }

  /**
   * The rule on tools' pictures once more, right before a request that leaves this machine is built: a tool may have
   * taken one in this turn, or the owner turned `[share] toolPictures` off since it began.
   */
  private keepToolPictures(): AgentEvent | undefined {
    if (!this.conversation.view.messages.some((m) => m.role === 'tool' && m.images?.length)) return undefined;
    const to = this.pictureReader(this.model);
    return to.here ? undefined : this.leaveOutFor(to);
  }

  /** `history` as a side request may carry it, by the same rule. */
  private withoutKeptPictures(history: readonly StoredMessage[]): readonly StoredMessage[] {
    const to = this.pictureReader(this.model);
    return to.here ? history : leaveOutUnseen(history, to);
  }

  /** The notice that images are gone from this conversation (StoredMessage.imagesGone), the first time it goes on. */
  private goneNotice(): AgentEvent | undefined {
    const gone = this.conversation.view.messages.reduce((n, m) => n + (m.imagesGone ?? 0), 0);
    if (!gone || this.toldGone) return undefined;
    this.toldGone = true;
    const what =
      gone === 1
        ? 'An image in this conversation could not be read back from its save, so the model no longer sees it. Attach it again to ask about it.'
        : `${gone} images in this conversation could not be read back from its save, so the model no longer sees them. Attach them again to ask about them.`;
    return { type: 'notice', text: what };
  }

  /** The reasoning of these replies was refused, or takes too much room: it is never sent again, so requests agree. */
  private forgetReasoning(replies: CarriedReasoning['replies']) {
    this.conversation.apply({ kind: 'rewrite', map: (messages) => withReasoningRefused(messages, replies) });
  }

  /** Add messages to the end of the conversation (see Conversation's append). */
  private add(...messages: StoredMessage[]) {
    if (messages.length) this.conversation.apply({ kind: 'append', messages });
  }

  /**
   * This step's model request, streamed through the watchdog (a stall limit, a decode cap and a loop detector). The
   * reply, when one came back, is already in history. A request that failed in a way worth one more try (cut off,
   * the local server stopped, the watchdog tripped) returns 'retry' with the next step set up; 'stop' ends the turn.
   */
  private async *requestStep(
    state: TurnState,
    step: number,
    opts: TurnOptions,
  ): AsyncGenerator<
    AgentEvent,
    | {
        reply?: Message;
        cutOffAt?: LengthStop;
        salvaged?: Salvaged;
        hitLimit?: boolean;
        stop?: LengthStop;
        stoppedBy?: ProviderStop;
      }
    | 'retry'
    | 'stop'
  > {
    const reasoning = reasoningReplay(this.config, this.model);
    const kept = this.keepToolPictures();
    const { messages: history } = this.conversation.view;
    const req = buildRequest({ prefix: this.frozenPrefix, history, reasoning, model: this.model });
    const carried = this.carriedTo();
    if (kept) yield kept;
    let own = carried?.details;
    let thinkingRefused: string | undefined;
    // The owner's level as this request read it: they may change it while the reply streams.
    const chosenThink = this.think;
    const stepThink = state.noThinkOnce
      ? false
      : routeThinking({
          enabled: chosenThink,
          step: this.nextStep,
          policy: this.config.thinking.policy,
          toggleUnsafe: this.toggleUnsafe.has(this.model) || storedToggleUnsafe(this.model),
        });
    state.noThinkOnce = false;
    // The owner's values for the model (/tune), a model's recommended ones (Qwen4), or the mode's temperature. Sampling
    // is not part of the prompt, so the cached prefix is unaffected when it changes between steps.
    const { temperature, ...sampling } = requestSampling(this.config, this.model, this.mode, !!stepThink);
    // Only before a new conversation's first request: with one server slot, a restore replaces what the slot holds,
    // and a resumed conversation may still be warm there, its whole history and not just the prefix.
    if (this.slotCache === undefined) {
      const resumed = this.conversation.view.messages.some((m) => m.role === 'assistant');
      this.slotCache = resumed || this.background ? null : (sessionSlot(this.config, this.model) ?? null);
    }
    // Again before the retry when nothing answered the first time: the failed request had quail start the server.
    if (this.slotCache && !this.slotCache.answered && this.slotCache.model === this.model) {
      const ms = await this.slotCache.restore(prefixBytes(this.frozenPrefix), opts.signal);
      if (ms) state.earlierLoad = { model: this.model, ms, prevUse: this.lastUseOf(this.model) };
    }
    yield this.requestEvent(req, own);
    holdModel(this, this.model); // the heavy one may have the turn by now
    let prevUse = this.lastUseOf(this.model);
    const sentAt = Date.now();
    const limits = this.config.watchdog;
    const cap = decodeCap(limits, this.model, levelOf(stepThink));
    const watch = new Watchdog(limits.requestSec, opts.signal);
    const drafts = new DraftedCalls(state.byName);
    const started = Date.now();
    let reply: Message | undefined;
    let cutOffAt: LengthStop | undefined;
    let salvaged: Salvaged | undefined;
    let hitLimit = false;
    let stop: LengthStop | undefined;
    let stoppedBy: ProviderStop | undefined;
    let failed: StepFailure | undefined;
    let failure: unknown;
    let without: WithoutPictures | undefined;
    let heard = false;
    const sent = !opts.signal.aborted;
    try {
      const stream = chatStream(this.config.host, {
        model: this.model,
        messages: req.messages,
        carries: this.carries(),
        tools: req.tools,
        think: stepThink,
        numCtx: requestCtx(this.config, this.model),
        keepAlive: keepAlive(this.config, this.model),
        temperature,
        sampling,
        // A retry (after a rejected tool call or a reply cut off mid-stream) goes without the seed: the same seed on
        // the same prompt tends to reproduce the same reply. The seed is a sampling option, not part of the prompt,
        // so the cached prefix is unaffected.
        seed: state.badToolCallRetried || state.cutOffRetried ? undefined : this.seed,
        maxTokens: cap > 0 ? cap : undefined,
        replayThinking: reasoning === 'preserve',
        ownReasoning: own,
        onReasoningRefused: () => {
          own = undefined;
          if (carried) this.forgetReasoning(carried.replies);
        },
        onReasoningLeftOut: () => {
          own = undefined;
        },
        onThinkingRefused: ({ message: reason }, off) => {
          const { policy } = this.config.thinking;
          const why = { reason, sent: stepThink, chosen: chosenThink, off, policy };
          if (!this.toldThinking.has(this.model)) thinkingRefused = thinkingRefusedNotice(this.model, why);
        },
        // A picture that the server names is tried without first. When none is named, the reasoning is, then the thinking
        // field, and then all of it without the picture: a server may refuse each of them and answer only without any. A
        // conversation that stopped before that was refused in the same way with every later message.
        blamesPicture: (e) => goOnWithout(e, this.conversation.view.messages, this.model)?.mark.tried,
        holdsMoney: this.holdsMoney,
        refuseTooLong: true,
        cacheKey: this.id,
        extraTools: this.surface?.extras.map(toOllamaTool),
        signal: watch.signal,
      });
      for await (const ev of shownReading(stream)) {
        // Also when it is only reading: the slot then holds this conversation.
        if (this.slotCache) this.slotCache.answered = true;
        // Before the rest, since it is nothing of the reply: the watchdog goes on counting to the first token.
        if (ev.type === 'reading') {
          yield ev;
          continue;
        }
        // The server answered: from here on, one that can't be reached is a lost connection (restartNotice).
        if (!heard) {
          heard = true;
          const server = restartableServer(this.config, this.model);
          if (server) noteServerSeen(server.address);
        }
        if (ev.type !== 'waiting') {
          if (state.refusal) state.refusal.answered = true; // the room made was enough
          state.triedWithout = undefined;
        }
        if (ev.type === 'done') {
          const { earlierLoad } = state;
          state.earlierLoad = undefined;
          let serverStarted: boolean | undefined;
          if (earlierLoad?.model === this.model) {
            ev.stats = countLoad(ev.stats, earlierLoad.ms);
            ({ prevUse, serverStarted } = earlierLoad);
          }
          const m = ev.message;
          if (ev.stats.recoveredCalls) for (const c of m.tool_calls ?? []) this.textCalls.add(c);
          state.startReply();
          state.thoughtOf = ev.stats.thoughtOf ?? [];
          // Here, since the model can hear of the reply in more ways than one: a plan in it approved, a check, a hook.
          for (const call of state.thoughtOf) state.textNotRun(toolAsked(call, state.byName));
          state.leftOutCall = !!ev.stats.leftOutCall;
          if (state.leftOutCall) state.sentBack = 'now';
          for (const [i, raw] of (ev.stats.unreadArguments ?? []).entries())
            if (raw !== undefined && m.tool_calls?.[i]) this.unreadArguments.set(m.tool_calls[i], raw);
          const reload = await this.reloadCause(ev.stats.metrics, { step, prevUse, sentAt, serverStarted });
          if (reload?.notice) yield { type: 'notice', text: reload.notice };
          if (thinkingRefused) {
            this.toldThinking.add(this.model);
            yield { type: 'notice', topic: 'thinking', tone: 'info', text: thinkingRefused };
          }
          // Out of tokens while still thinking: nothing usable came back.
          const { doneReason } = ev.stats.metrics;
          if (doneReason === 'length' && !m.tool_calls?.length && !m.content.trim() && !state.leftOutCall) {
            watch.tripped = 'decode_cap';
            this.recorder.record(
              req.messages,
              req.tools ?? [],
              ev.stats,
              m,
              state.byName,
              step,
              stepThink,
              watch.tripped,
              undefined,
              reload?.cause,
              own,
            );
            break;
          }
          reply = m;
          hitLimit = ev.stats.metrics.doneReason === 'length';
          stoppedBy = providerStop(ev.stats.metrics.doneReason);
          // What the reply ran into: the decode cap, or the context window when the conversation filled it first.
          stop = hitLimit
            ? lengthStop(ev.stats.metrics, cap, this.numCtx, tunesWindow(this.config, this.model))
            : undefined;
          // A reply stopped while writing tool calls: only its last call can be cut off (see ToolRunner.cutOff).
          // Calls recovered from text were recovered only because their JSON was complete, so none is cut off.
          cutOffAt = stop && m.tool_calls?.length && !ev.stats.recoveredCalls ? stop : undefined;
          // A cut-off write_file keeps its complete lines: its arguments become the salvaged ones before it is stored.
          if (cutOffAt !== undefined)
            salvaged = salvageCutOff(m.tool_calls ?? [], ev.stats.cutOffArguments, {
              cwd: this.cwd,
              byName: state.byName,
              stop: cutOffAt,
            });
          const kept =
            carried && ev.reasoningDetails ? { details: ev.reasoningDetails, answered: carried.answered } : undefined;
          yield* this.acceptReply(m, ev.stats, req, {
            state,
            sentReasoning: own,
            ownReasoning: kept,
            step,
            stepThink,
            chosenThink,
            reasoning,
            reloadCause: reload?.cause,
          });
        } else if (ev.type === 'progress') {
          watch.progress('', ev.args);
          const draft = drafts.next(ev.call);
          if (draft) yield draft;
        } else if (ev.type === 'waiting') {
          watch.waiting(ev.forRoom);
          if (ev.notice) yield { type: 'notice', text: ev.notice };
        } else {
          if (ev.type === 'text') state.partial += ev.text;
          watch.progress(ev.text);
          yield ev;
        }
      }
    } catch (e) {
      failure = e;
      // A watchdog's cancel is recorded with its trip, below.
      const cost = costOfFailed(e, this.model, sent && opts.signal.aborted && !watch.tripped);
      this.recorder.brokenOff(step, stepThink, cost, Date.now() - started);
      const { messages } = this.conversation.view;
      if (!opts.signal.aborted && !runsHere(this.config.host, this.model))
        without = goOnWithout(e, messages, this.model);
      if (!without && refusedOutright(e, messages, this.model, answeredBy(messages))) throw e;
      if (!without && (!watch.tripped || opts.signal.aborted))
        failed = stepFailure(e, state, opts.signal, this.config, this.model);
    } finally {
      watch.stop();
      this.followRefusedOff();
    }
    if (without) {
      const { messages, says, mark } = without;
      this.conversation.apply({ kind: 'rewrite', map: () => messages });
      if (mark.tried === 'unexplained') state.triedWithout = mark;
      state.partial = '';
      this.nextStep = 'retry';
      // Refused before it answers, a request costs nothing. In the middle of a reply, some of that was written.
      const hadBegun = failure instanceof BackendError && failure.cost !== undefined;
      const charge = hadBegun ? '. The provider may charge for the part it had already written.' : '';
      yield { type: 'notice', text: `${says} — trying again${charge}`, discard: true };
      return 'retry';
    }
    if (failed === 'cut_off') {
      state.cutOffRetried = true;
      state.partial = '';
      this.nextStep = 'retry';
      yield { type: 'notice', text: brokenOffNotice(failure), discard: true };
      // A provider that failed a moment ago gets one: the next try is the last.
      if (failure instanceof BackendError && failure.kind === 'stopped')
        await abortableDelay(this.hostedRetryMs, opts.signal);
      return 'retry';
    }
    if (failed === 'bad_tool_call') {
      state.badToolCallRetried = true;
      state.partial = '';
      this.nextStep = 'retry';
      yield { type: 'notice', text: "The server couldn't read the model's tool call — trying again", discard: true };
      return 'retry';
    }
    if (failed === 'too_long') {
      yield* this.refusedAsTooLong(failure, state, opts.signal);
      return 'retry';
    }
    if (failed === 'hosted_busy') {
      const asked = failure instanceof BackendError ? failure.retryAfterMs : undefined;
      const wait = hostedRetryDelay(this.hostedRetryMs, state.hostedRetries, asked);
      state.hostedRetries++;
      state.partial = '';
      this.nextStep = 'retry';
      const notice = hostedRetryNotice(failure, wait, state.hostedRetries);
      if (notice) yield { type: 'notice', text: notice, discard: true };
      await abortableDelay(wait, opts.signal);
      return 'retry';
    }
    if (failed === 'hand_back') return yield* this.handBack(state, (failure as Error).message, opts.signal);
    if (failed) {
      state.serverRestarted = true;
      const server = restartableServer(this.config, this.model)!;
      yield { type: 'notice', ...restartNotice(server, failed) };
      await server.restart(failed, opts.signal);
      state.partial = '';
      this.nextStep = 'retry';
      return 'retry';
    }
    const { tripped } = watch;
    if (tripped) {
      if (tripped !== 'decode_cap') this.recorder.trip(step, stepThink, tripped, Date.now() - started);
      // Not asked again: the wait would start over at the back of the provider's queue.
      if (watch.waitedSec) {
        state.partial = '';
        if (state.handedOverFrom !== undefined)
          return yield* this.handBack(
            state,
            `for ${watch.waitedSec}s it sent nothing but signals that it is busy`,
            opts.signal,
          );
        yield this.stopped('watchdog', waitedNotice(watch.waitedSec, !this.background), { serverGaveUp: true });
        return 'stop';
      }
      return yield* this.afterTrip(tripped, state, limits.requestSec, cap, opts.signal);
    }
    state.partial = '';
    state.cutOffRetried = false; // the step finished: a cut-off at a later step gets its own retry
    state.badToolCallRetried = false;
    state.hostedRetries = 0;
    state.refusal = undefined;
    this.guessedWindow = undefined;
    // The slot now holds the prefix and the first exchange: saved once, for the next conversation's first request.
    // Not with money records in it, as after a first reply that failed: the file would hold them.
    if (reply && !this.holdsMoney && this.slotCache?.model === this.model) await this.slotCache.save(opts.signal);
    return { reply, cutOffAt, salvaged, hitLimit, stop, stoppedBy };
  }

  /**
   * The server refused the step's request as longer than the context window: note what it said, so the next step makes
   * room by its figures and not quail's, and say so. When no room would help, or the one time room was made did not,
   * the conversation goes back to what it was before the first refusal (undoUnansweredRoom), and the turn to the model
   * it was handed over from; without one it ends (throws).
   */
  private async *refusedAsTooLong(e: unknown, state: TurnState, signal: AbortSignal): AsyncGenerator<AgentEvent> {
    const { view } = this.conversation;
    const again = state.refusal !== undefined;
    const { counted, sinceCompaction } = this;
    const before = state.refusal?.before ?? { view, counted: { ...counted }, sinceCompaction };
    state.refusal = { before, answered: false };
    const smaller = this.noteOverflow(overflowOf(e) ?? {}, view.messages.length);
    if (again || this.instructionsFillWindow) {
      const why = this.whyNoRoom();
      if (state.handedOverFrom === undefined)
        throw new BackendError(`${why} ${LARGER_WINDOW_ADVICE}`, 'bad_request', (e as BackendError).status);
      yield* this.handBack(state, why, signal);
      return;
    }
    state.partial = '';
    this.nextStep = 'retry';
    if (smaller) yield { type: 'notice', text: smaller };
    const text = `The conversation is longer than ${this.model}'s context window (${this.numCtx.toLocaleString('en-US')} tokens) — making room and trying again`;
    yield { type: 'notice', text, discard: true };
  }

  /** Why a model whose server refused the conversation as too long can't answer it at all. */
  private whyNoRoom(): string {
    const n = (x: number) => x.toLocaleString('en-US');
    return this.instructionsFillWindow
      ? `quail's instructions and tools alone take about ${n(this.prefixTokens(0))} tokens, and ${this.model}'s context window is ${n(this.numCtx)}.`
      : `${this.model}'s server still refuses the conversation as too long for its context window after quail made room, so the conversation is back as it was.`;
  }

  /**
   * Undo the room made after a server's refusal, when the server never took the result: a summary, a removed tool
   * output or a shortened message was only ever worth it for an answer.
   */
  private undoUnansweredRoom(state: TurnState) {
    if (!state.refusal || state.refusal.answered) return;
    const { before } = state.refusal;
    state.refusal = undefined;
    this.conversation.apply({ kind: 'restore', to: before.view });
    this.counted = before.counted;
    this.sinceCompaction = before.sinceCompaction;
    this.underestimate = 1;
  }

  /** quail's last request to `model`, by any of its conversations and jobs. */
  private lastUseOf(model: string): ModelUse | undefined {
    return lastModelUse(modelServer(this.config.host, remoteModel(model)), model);
  }

  /**
   * Why the model reloaded for this request, when it did, and the user's notice the first time another program is
   * the cause. Only a slow reload in the middle of a turn asks Ollama what it has loaded (one quick /api/ps call), so
   * normal steps wait for nothing; a failed call leaves the cause unknown and says nothing. The notice is an event for
   * the user, never a message the model sees: the conversation and its cached prefix are untouched.
   */
  private async reloadCause(
    m: RequestMetrics,
    request: Pick<ReloadFacts, 'step' | 'prevUse' | 'sentAt' | 'serverStarted'>,
  ): Promise<{ cause: ReloadCause; notice?: string } | undefined> {
    const { host } = this.config;
    const server = modelServer(host, remoteModel(this.model));
    const verdict = reloadVerdict({
      model: this.model,
      metrics: m,
      ...request,
      keepAlive: keepAlive(this.config, this.model),
      usedSince: (seq) => modelsUsedSince(server, seq),
      unloadedAt: unloadedAt(),
    });
    if (verdict !== 'ask') return verdict && { cause: verdict };
    const loaded = await loadedModelsWithin(host, PS_TIMEOUT_MS);
    const foreign = loaded ? foreignModels(loaded, [this.model, ...modelsUsed(host)], this.config.aliases) : [];
    if (!foreign.length) return { cause: 'unknown' };
    if (this.otherReloadNoticed) return { cause: 'other' };
    this.otherReloadNoticed = true;
    return { cause: 'other', notice: otherProgramNotice(this.model, m.loadMs, foreign) };
  }

  /**
   * A model seen refusing Off in this request (client.ts marks it and retries) reasons whatever is asked, so a level
   * of off would make the status bar say "no think" while it thinks: move the level to the nearest one it takes.
   */
  private followRefusedOff(): void {
    if (this.think !== false || !alwaysThinks(this.model)) return;
    this.think = thinkOf(clampLevel(levelOf(this.think), offeredLevels(this.config, this.model)));
  }

  /** The notice that ends a turn the model didn't finish, and the record of which guard ended it, and for whose fault. */
  private stopped(by: TurnGuard, text: string, { serverGaveUp = false } = {}): AgentEvent {
    this.stoppedBy = by;
    this.serverGaveUp = serverGaveUp;
    return { type: 'notice', text: this.modelAdvice(text), ends: true };
  }

  /**
   * `text` with where the model is set, when it advises /model (or is `about` the model) in a turn on the one a custom
   * command's file names: that command's next run would take the file's again, whatever /model says.
   */
  private modelAdvice(text: string, about = /(^|[\s(])\/model\b/.test(text)): string {
    const named = this.pins?.model;
    if (!about || !named || this.model !== routeModel(this.config, named)) return text;
    return `${asSentence(text)} This command's file names the model, so change its \`model:\` line instead.`;
  }

  /** The error that ends a turn, with modelAdvice where it is about the model. */
  private namesCommandFile(e: unknown): unknown {
    if (!(e instanceof BackendError)) return e;
    const says = this.modelAdvice(e.message, e.kind === 'model_not_found' || undefined);
    return says === e.message ? e : new BackendError(says, e.kind, e.status);
  }

  /** A runaway request was cancelled: retry it once without thinking (on Ollama the only hard limit on reasoning). */
  private async *afterTrip(
    tripped: Trip,
    state: TurnState,
    stallSec: number,
    cap: number,
    signal: AbortSignal,
  ): AsyncGenerator<AgentEvent, 'retry' | 'stop'> {
    state.partial = '';
    const what =
      tripped === 'timeout'
        ? `stalled for ${stallSec}s`
        : tripped === 'loop'
          ? 'started repeating itself'
          : cap > 0
            ? `hit the ${cap}-token limit while thinking`
            : 'hit its output limit while thinking';
    if (state.watchdogRetried) {
      if (state.handedOverFrom !== undefined) return yield* this.handBack(state, `it ${what} again`, signal);
      const next = this.background
        ? 'Raise the limits under [watchdog] in config.toml, or switch to another model with /model.'
        : 'Try rephrasing, /heavy, or raise watchdog limits in the config.';
      yield this.stopped('watchdog', `The model ${what} again — stopped. ${next}`, {
        serverGaveUp: tripped === 'timeout',
      });
      return 'stop';
    }
    state.watchdogRetried = true;
    state.noThinkOnce = true;
    this.nextStep = 'retry';
    yield { type: 'notice', text: `The model ${what} — retrying without thinking`, discard: true };
    return 'retry';
  }

  /** The model's reply arrived: record it, learn from a think toggle, update the context size, and store it. */
  private *acceptReply(
    m: Message,
    stats: Stats,
    req: BuiltRequest,
    o: {
      state: TurnState;
      step: number;
      stepThink: Think | undefined;
      /** The owner's thinking level when the request was built, before the router chose stepThink from it. */
      chosenThink: Think | undefined;
      reasoning: ReasoningReplay;
      reloadCause?: ReloadCause;
      /** The reasoning that went with the request, and the reply's own, to be kept with it. */
      sentReasoning?: SentReasoning;
      ownReasoning?: OwnReasoning;
    },
  ): Generator<AgentEvent> {
    const { state } = o;
    // Only the model's own answered step takes the outcomes; a cut-off request leaves them for its retry.
    const extended = this.recorder.record(
      req.messages,
      req.tools ?? [],
      stats,
      m,
      state.byName,
      o.step,
      o.stepThink,
      undefined,
      state.outcomes.splice(0),
      o.reloadCause,
      o.sentReasoning,
    );
    // Some templates render the conversation differently per think flag, so switching it per step re-reads
    // everything. Only a request that extended the previous one on the same model, whose cache the server
    // would otherwise have reused, can show that.
    const notice =
      extended &&
      state.lastThink !== undefined &&
      o.stepThink !== state.lastThink &&
      !stats.metrics.reloaded &&
      measuresCache(stats.metrics) &&
      observeThinkToggle(this.model, {
        evaluated: stats.metrics.evaluatedTokens,
        promptTokens: stats.metrics.promptTokens,
        prevPromptTokens: extended.promptTokens,
        byUser: state.lastChosenThink !== o.chosenThink,
      });
    if (notice) {
      this.toggleUnsafe.add(this.model);
      yield { type: 'notice', tone: 'info', ...notice };
    }
    state.lastThink = o.stepThink;
    state.lastChosenThink = o.chosenThink;
    // evalTokens includes thinking; it stays in the context only when reasoning is replayed, or goes back as it came.
    const { thinking } = m;
    const { ownReasoning } = o;
    const goesBack = ownReasoning ? sendableDetails(ownReasoning.details).length > 0 : o.reasoning === 'preserve';
    const thinkTokens = thinking && !goesBack ? stats.metrics.reasoningTokens || Math.round(thinking.length / 4) : 0;
    // Stored byte-exact, reasoning included; buildRequest decides what is sent back. `at` is when the reply was
    // complete, for the transcript a client draws; it is never sent back.
    const stored: StoredMessage = {
      ...canonicalMessage(m, 'preserve'),
      at: Date.now(),
      by: this.model,
      ...(ownReasoning ? { ownReasoning } : {}),
    };
    this.add(stored);
    this.answeredBy = this.model;
    // After the reply is stored: the count covers it.
    this.lastPromptTokens = stats.promptTokens + Math.max(0, stats.evalTokens - thinkTokens);
    // Reasoning that stayed out of this request alone goes with the next one, on top of this count.
    if (!o.sentReasoning) this.counted.reasoning -= this.carriedChars(this.conversation.view.messages.length - 1);
    this.countedBy.set(this.model, {
      tokens: this.counted.tokens,
      messages: this.conversation.view.messages,
      reasoning: this.counted.reasoning,
      estimated: !!stats.metrics.promptEstimated,
    });
    this.underestimate = 1;
    // The server took more than the window it once named: it was started again with a larger one, or a router sent the
    // request to another provider.
    const named = this.namedWindow(this.model);
    if (named && !stats.metrics.promptEstimated && stats.promptTokens > named) this.serverWindow.delete(this.model);
    yield { type: 'assistant', message: m, stats };
  }

  /**
   * The model answered without tool calls. The turn is done unless something sends it back for another step: an empty
   * reply (retried once on the heavy model, or on the small one when the heavy one sent it), a plan written as text in
   * plan mode, a failing automatic check after edits, or a Stop hook. 'again' means the next step's request is set up.
   */
  private async *finishStep(
    assistant: Message | undefined,
    state: TurnState,
    opts: TurnOptions,
  ): AsyncGenerator<AgentEvent, 'again' | 'done'> {
    const isBlank = !assistant?.content.trim();
    // The reply was never sent: adding to it or taking it back changes nothing the server has cached.
    if (state.leftOutCall)
      this.conversation.apply({ kind: 'amendLast', text: isBlank ? CUT_CALL_NOTE : `\n\n${CUT_CALL_NOTE}` });
    else if (isBlank) {
      this.conversation.apply({ kind: 'dropLast' });
      this.counted.messages = this.conversation.view.messages.length;
    }
    const empty = isBlank && !state.leftOutCall;
    // An empty reply is a failure mode of small models: it is retried once on the heavy model. A heavy model that has
    // the turn and sends one gives the turn back, once.
    if (empty) {
      if (!state.escalated) {
        state.strikes = Math.max(state.strikes, this.escalateAfter - 1);
        const before = this.model;
        this.strike(state, 'gave an empty reply');
        yield* this.handOver(state, opts.signal);
        if (this.model !== before) {
          this.nextStep = 'retry';
          return 'again';
        }
      } else if (state.handedOverFrom !== undefined && !opts.signal.aborted) {
        yield* this.handBack(state, 'it sent an empty reply', opts.signal);
        return 'again';
      }
    }
    const outcome = yield* this.finishChecks(assistant, state, opts);
    // Said last: a failing check or a Stop hook sends an empty reply back to work like any other, and that run may
    // still finish. `ends` is a headless run's error, so it is only for a turn that is over.
    if (empty && outcome === 'done' && !opts.signal.aborted)
      yield this.stopped('empty-reply', await this.emptyReplyNotice(opts.signal));
    return outcome;
  }

  /** What may send a reply without tool calls back for another step: see finishStep. */
  private async *finishChecks(
    assistant: Message | undefined,
    state: TurnState,
    opts: TurnOptions,
  ): AsyncGenerator<AgentEvent, 'again' | 'done'> {
    if (this.ephemeral || opts.signal.aborted) return 'done';
    // Small models often write the plan as text instead of calling exit_plan: offer it for approval anyway. Only a
    // numbered list counts: an answer with bullet points is not a plan.
    if (this.planMode && assistant && numberedSteps(assistant.content).length >= 2) {
      const r = yield* this.approvePlan(assistant.content, opts.approve);
      if (r.outcome === 'rejected') return 'done';
      this.add({
        role: 'user',
        kind: 'harness',
        content:
          r.outcome === 'feedback'
            ? `[plan feedback] Change the plan: ${r.feedback}`
            : `[plan approved${this.auto ? ', auto mode on' : ''}] Implement the plan now, step by step, marking progress with the plan tool. Verify the result when done.`,
      });
      this.nextStep = 'user';
      return 'again';
    }
    // Nothing else says that the call didn't run: the model would wait for a result, and the owner see only markup.
    if (state.thoughtOf.length) {
      const tool = state.thoughtOf[0].function.name;
      const notRun = `Not run: the ${inOneLine(tool)} call in this reply may only be part of its reasoning`;
      if (state.toldThoughtOf) yield { type: 'notice', text: notRun, tone: 'info' };
      else {
        state.toldThoughtOf = true;
        yield { type: 'notice', text: `${notRun} — asked the model whether it meant it`, tone: 'info' };
        this.add({ role: 'user', kind: 'harness', content: thoughtCallMessage(tool) });
        this.nextStep = 'continue';
        return 'again';
      }
    }
    // A reply that announces its next step hasn't finished, so it goes back before any finish check runs on it.
    if (this.continueApplies(state, assistant)) {
      state.announceNudges++;
      yield { type: 'notice', text: "Continue: the reply said what it would do next but didn't do it", tone: 'info' };
      this.add({ role: 'user', kind: 'harness', content: CONTINUE_MESSAGE });
      this.nextStep = 'continue';
      return 'again';
    }
    // Verify first, then the finish gate: the gate only asks once verify passes (no point reviewing code that doesn't
    // build), and any fix the gate leads to marks the turn edited again, so the next finish runs verify on it.
    const verified = yield* this.verifyEdits(state, opts);
    if (verified !== 'passed') return verified;
    if (this.finishGateApplies(state)) {
      state.finishChecked = true;
      yield { type: 'notice', text: 'Finish check: asked the model to check its work against the task', tone: 'info' };
      this.add({ role: 'user', kind: 'harness', content: FINISH_CHECK_MESSAGE });
      this.nextStep = 'finish_check';
      return 'again';
    }
    // After the finish gate: running the app is worth more once the code has been checked against the task.
    if (this.tryItApplies(state)) {
      state.triedIt = true;
      yield { type: 'notice', text: 'Try it: asked the model to run what it built and use it', tone: 'info' };
      const tools = { screen: state.byName.has(SCREEN_TOOL), browser: browserTools(state.byName.keys()) };
      this.add({ role: 'user', kind: 'harness', content: tryItMessage(tools) });
      this.nextStep = 'try_it';
      return 'again';
    }
    // Whatever an earlier turn left is checked by now, or nothing checks it.
    if (state.owed && !this.planMode) state.owed = NOTHING_OWED;
    const h = state.stopBlocks < 3 && (await this.runHook('Stop', opts.signal, { result: assistant?.content }));
    if (!h) return 'done';
    for (const w of h.warnings) yield { type: 'notice', text: w };
    if (!h.block) return 'done';
    state.stopBlocks++;
    yield { type: 'notice', text: `Stop hook: ${h.block.split('\n')[0]}` };
    this.add({ role: 'user', kind: 'harness', content: `${STOP_HOOK} Before finishing: ${h.block}` });
    this.nextStep = 'user';
    return 'again';
  }

  /**
   * Whether the continue nudge sends this reply back: on, code mode outside plan mode (where "Let me look at…" ends a
   * plan the user is about to read), fewer than two nudges, an announced step.
   */
  private continueApplies(state: TurnState, assistant: Message | undefined): boolean {
    const on = this.settings.checks.continueOnAnnounce && this.mode === 'code' && !this.planMode;
    // One cut short in the call it announced ends the turn, as any cut reply does: the call would only be cut again.
    if (!on || state.leftOutCall || state.announceNudges >= 2) return false;
    return announcesNextStep(assistant?.content ?? '');
  }

  /** Whether the finish gate sends this turn back: on, code mode, files edited this turn, not yet fired this turn. */
  private finishGateApplies(state: TurnState): boolean {
    return !!this.settings.checks.finishGate && this.mode === 'code' && state.edited && !state.finishChecked;
  }

  /** Whether the try-it nudge sends this turn back: on, code mode outside plan mode, UI files edited, once a turn. */
  private tryItApplies(state: TurnState): boolean {
    const on = this.settings.checks.tryIt && this.mode === 'code' && !this.planMode;
    return !!on && state.uiEdited && !state.triedIt;
  }

  /**
   * Automatic check: a turn that changed files must pass `verify` (or, in code mode, the build command quail detected)
   * before it can finish. A failure goes back to the model as a harness message ('again'), up to checks.maxRounds.
   */
  private async *verifyEdits(
    state: TurnState,
    opts: TurnOptions,
  ): AsyncGenerator<AgentEvent, 'passed' | 'again' | 'done'> {
    let verify = this.mode === 'code' ? this.settings.checks.verify : '';
    let detected = false;
    if (!verify && this.mode === 'code' && this.turn.edited && !this.ephemeral) {
      verify = autoVerify(this.cwd, this.settings.checks.auto ?? 'build');
      detected = !!verify;
      if (detected) {
        const warnings: string[] = [];
        const { run, notice } = await this.autoChecks.allow(verify, {
          cwd: this.cwd,
          approval: (args) => this.needsApproval(runCommandTool, args, 'exec'),
          hookBlock: async (args) => {
            const pre = await this.runHook('PreToolUse', opts.signal, { tool: runCommandTool.name, args });
            warnings.push(...(pre?.warnings ?? []));
            // A stop kills the hook, so it said nothing of the command, which must not be remembered as allowed.
            return opts.signal.aborted ? 'the turn was stopped' : pre?.block;
          },
          approve: opts.approve,
          allowForProject: (rule) => this.allowForProject(rule),
        });
        if (opts.signal.aborted) return 'done';
        for (const text of warnings) yield { type: 'notice', text };
        if (notice) yield { type: 'notice', text: notice };
        verify = run ?? '';
      }
    }
    if (!verify || !this.turn.edited || state.verifyRounds >= this.settings.checks.maxRounds) return 'passed';
    this.turn.edited = false;
    const run = this.policy.checkRun(
      verify,
      detected ? this.autoChecks.sandboxed(verify, this.config.sandbox) : this.sandboxesProjectCommands(),
    );
    if (run.skip) {
      yield { type: 'notice', text: run.skip };
      return 'passed';
    }
    state.unverified = true;
    const r = yield* runVerify(verify, {
      config: this.config,
      cwd: this.cwd,
      signal: opts.signal,
      sandbox: run.sandbox,
      offline: run.offline,
    });
    if (opts.signal.aborted) return 'done';
    state.unverified = !r.ok;
    if (r.ok) return 'passed';
    state.verifyRounds++;
    this.add({ role: 'user', kind: 'harness', content: r.message });
    this.nextStep = 'check';
    return 'again';
  }

  /**
   * Why an answer stops mid-sentence: the context window filling up, the decode cap (`watchdog.maxTokens`) or a
   * limit the server set. /compact is named only when it has something to take out: an answer that is the whole
   * conversation is summarized when the next message makes room for itself. Nobody says "continue" to a session that
   * quail started itself.
   */
  private cutOffAnswerNotice(stop: LengthStop | undefined): string {
    if (stop?.by === 'window') {
      const raise = stop.tunes
        ? "raise the model's context window with /tune"
        : 'raise [context] for this model in config.toml';
      const what = `The answer stopped because the conversation filled the ${stop.tokens}-token context window, and may be cut off.`;
      if (this.background) return `${what} To get all of it, ${raise}.`;
      const next = this.compactionPlan()
        ? `Run /compact, then say "continue" to get the rest; or ${raise}.`
        : `Say "continue" to get the rest, written from a summary of this answer. To keep all of it, ${raise} first.`;
      return `${what} ${next}`;
    }
    const cap = this.config.watchdog.maxTokens;
    const limit = cap > 0 ? `the ${cap}-token limit (watchdog.maxTokens in config.toml)` : "the server's token limit";
    const what = `The answer stopped at ${limit} and may be cut off.`;
    return this.background ? what : `${what} Say "continue" to get the rest.`;
  }

  /**
   * The notice for a turn that ran out of steps. "Say continue" only works in a chat, where a person can answer; a
   * headless run has no one to say it, so it is told which setting lets the run take more steps. What quail starts itself
   * has a limit of its own, which no setting changes (PurposeSpec.steps); one without tools has a single step, for its
   * answer, so a Stop hook that sends that back ends it.
   */
  private stepLimitNotice(opts: TurnOptions): string {
    const limit = this.config.maxSteps;
    const last = this.conversation.view.messages.at(-1);
    if (this.background && last?.role === 'tool' && !this.tools.length)
      return `${this.model} called a tool instead of writing its answer.`;
    if (this.background && last?.kind === 'harness' && last.content.startsWith(STOP_HOOK))
      return `A Stop hook sent the answer back, and quail takes no more than ${countOf(limit, 'step')} for this. ${SEE_HOOKS}`;
    if (this.background) return `Stopped after ${countOf(limit, 'step')}, the most quail takes for this.`;
    if (opts.interactive) return `Reached the step limit (${limit}). Say "continue" to keep going.`;
    return `Reached the step limit (${limit}). Raise maxSteps in config.toml to let a run take more steps.`;
  }

  /**
   * The notice for an empty reply that ended the turn without a retry on another model. It names the setting or
   * command that would change that, because the turn would otherwise just stop.
   */
  private async emptyReplyNotice(signal: AbortSignal): Promise<string> {
    if (this.background) return `${this.model} sent an empty reply.`; // there is no message to send again
    const heavy = this.config.models.heavy;
    const again = `${this.model} sent an empty reply. Send your message again, or try another model with /model.`;
    if (!heavy) return `${again} Set models.heavy to let quail retry on a bigger model.`;
    if (heavy === this.model || !this.mayEscalateTo(heavy)) return again;
    const remote = remoteModel(heavy);
    if (remote && missingKey(remote))
      return `${this.model} sent an empty reply, and the heavy model ${heavy} needs an API key, which isn't set, so quail couldn't retry on it. ${connectAdvice(remote.provider)}, or send your message again.`;
    if (remote || (await this.isInstalled(heavy, signal)) !== false) return again;
    return `${this.model} sent an empty reply, and the heavy model ${heavy} isn't installed, so quail couldn't retry on it. ${installHeavyAdvice(heavy)}, or send your message again.`;
  }

  /** Whether Ollama has `model`; undefined when it doesn't say within INSTALLED_LIMIT_MS, or `signal` ends the wait. */
  private isInstalled(model: string, signal?: AbortSignal): Promise<boolean | undefined> {
    const has = listModels(this.config.host).then(
      (ms) => ms.some((m) => m.name === model),
      () => false,
    );
    return untilStopped(signal, within(INSTALLED_LIMIT_MS, has));
  }

  /**
   * Whether a failing turn may move to `heavy`. Never from a hosted model to one on this machine: the hosted model was
   * picked on purpose and is usually the stronger one, so a local "heavy" model is a step down, not up (and quail web
   * has no local model to move to at all).
   */
  mayEscalateTo(heavy: string): boolean {
    return !isHosted(this.model) || isHosted(heavy);
  }

  /**
   * Count a failure towards escalation. Enough of them in a row, or one with `now` (a loop quail stopped), mark the
   * turn for the heavy model; handOver moves it once the step is done.
   */
  private strike(state: TurnState, reason: string, now = false) {
    if (state.strike(this.escalateAfter, now)) state.pendingEscalation = reason;
  }

  /**
   * Act on a strike that asked for the heavy model, between steps: with `escalation = "consult"` the first one this
   * turn asks it for advice and the turn carries on; a later one (or `"handover"`) hands it the turn.
   */
  private async *escalate(state: TurnState, signal?: AbortSignal): AsyncGenerator<AgentEvent> {
    if (state.pendingEscalation === undefined) return;
    if (this.config.escalation === 'handover' || state.consulted) yield* this.handOver(state, signal);
    else yield* this.consult(state, signal);
  }

  /**
   * The heavy model has the turn and can't answer: give it back to the model it came from, which carries on from what
   * is in the history. The turn doesn't move a second time (`escalated` stays set).
   */
  private async *handBack(state: TurnState, why: string, signal: AbortSignal): AsyncGenerator<AgentEvent, 'retry'> {
    const heavy = this.model;
    const from = state.handedOverFrom ?? heavy;
    state.handedOverFrom = undefined;
    this.undoUnansweredRoom(state); // made for the heavy model's window
    this.giveBackPictures(state);
    state.partial = '';
    state.cutOffRetried = false; // the other model gets its own tries at this step
    state.badToolCallRetried = false;
    state.watchdogRetried = false;
    state.hostedRetries = 0;
    state.refused.reset();
    // The GPU is the small model's again, also when Stop ends the wait for that.
    if (ollamaLoads(heavy)) await untilStopped(signal, makeRoomFor(this.config.host, from));
    this.model = from;
    this.nextStep = 'retry';
    yield {
      type: 'notice',
      text: `${heavy} couldn't answer: ${why.replace(/\.$/, '')}. ${from} carries on with the turn.`,
      discard: true,
    };
    // Making the heavy one's server ready may have stopped this one's, in a turn that started there (turnEvents).
    yield* this.prepareServer(from, signal);
    yield* this.leaveOutUnseenPictures(signal);
    return 'retry';
  }

  /**
   * The heavy model a stuck turn may turn to, or undefined. A handover and a consult both send it the conversation,
   * so both pass these checks: a heavy model is set and is another model, the move is not from a hosted model to a
   * local one (mayEscalateTo), it didn't fail this turn already, the model is installed or its API key is set, and the
   * conversation may leave for it (sendsOutTo). That last refusal is said once a turn.
   */
  private async *escalationTarget(
    state: TurnState,
    signal?: AbortSignal,
  ): AsyncGenerator<AgentEvent, string | undefined> {
    const heavy = this.config.models.heavy;
    if (!heavy || this.model === heavy || !this.mayEscalateTo(heavy)) return;
    if (state.heavyRefused || state.heavyFailed) return;
    const remote = remoteModel(heavy);
    if (!(remote ? !missingKey(remote) : await this.isInstalled(heavy, signal))) return;
    await this.learnWhereModelsRun(signal, heavy);
    const out = this.sendsOutTo(heavy);
    if (out) {
      state.heavyRefused = true;
      yield { type: 'notice', text: notSentTo(heavy, out) };
      return;
    }
    return heavy;
  }

  /**
   * What stops the conversation going to `model`, the heavy one or the one a custom command's file names (pinForTurn),
   * when that one doesn't run on this machine, as far as quail knows. It holds something the owner keeps from such models
   * (`[share]`, surelyHere), or it read a secret or a file outside the project (the egress guard, `[permissions]
   * askNetworkAfterSecrets`, runsHere). A session model on the same server has already sent that one everything it read,
   * so such a move sends nothing new out; what the owner keeps back goes to no server, and one with money records to no
   * such model whatever the settings say. Both are looked up as the profile routes them: between turns the session's own
   * may still be a name for another model. `from`: the model it goes from, when the session is on `model` already.
   */
  sendsOutTo(model: string, from = this.model): StaysFrom | undefined {
    const { host } = this.config;
    const to = routeModel(this.config, model);
    const own = routeModel(this.config, from);
    if (to === own) return;
    if (mustStayHere(host, to, this.holdsMoney))
      return { taint: 'has your money records in it', place: placeOf(host, to), remedy: MONEY_REMEDY };
    const kinds = keptBack(surelyHere(host, to), this.carries());
    if (kinds.length) return { kept: whyKept(kinds, to) };
    if (runsHere(host, to)) return;
    const server = serverOf(host, to);
    if (server !== undefined && server === serverOf(host, own)) return;
    const taint = this.policy.anyRead();
    // Said in a notice, and it may name a file.
    return taint ? { taint: nameInOneLine(taint), place: placeOf(host, to) } : undefined;
  }

  /**
   * Asks where models run, once the conversation has read a secret, a file outside the project, money records or
   * something else the owner keeps on this Mac: until the server has said so, sendsOutTo takes them to run elsewhere.
   * Without a `model`, as when a command or a subagent may yet name any, all the servers on this Mac are asked; with
   * one, only the server that can say it. A stop, or a server that takes too long, ends the wait, and what it hasn't
   * said stays unknown.
   */
  async learnWhereModelsRun(signal?: AbortSignal, model?: string): Promise<void> {
    if (!this.holdsMoney && !this.policy.anyRead() && !keptBack(false, this.carries()).length) return;
    const { host } = this.config;
    const places =
      model === undefined ? placesToAsk(host) : [whereToAsk(host, routeModel(this.config, model)) ?? []].flat();
    const asked = Promise.all(places.map((server) => askWhereModelsRun(host, server)));
    await within(this.whereLimitMs, asked, signal);
  }

  /**
   * Asks where this conversation's own model runs, whatever it has read by now: its tools leave out what that model may
   * not have (ToolContext.mayRead). Nothing is asked once the server there has said it, nor about a hosted model.
   */
  private async learnWhereThisRuns(signal: AbortSignal): Promise<void> {
    const { host } = this.config;
    const server = surelyHere(host, this.model) ? undefined : whereToAsk(host, this.model);
    if (server !== undefined) await within(this.whereLimitMs, askWhereModelsRun(host, server), signal);
  }

  /**
   * Why nothing goes to this session's model until the owner chooses one with /model or /heavy. It runs elsewhere, and
   * the conversation holds their money records or something else they keep on this Mac, as one does that was on a local
   * model before. Or another window read a secret or a file outside the project with a model of its own, and nobody chose
   * to send that here.
   */
  async secretHeldBack(signal?: AbortSignal): Promise<string | undefined> {
    const { host } = this.config;
    const model = routeModel(this.config, this.model);
    if (this.holdsMoney) {
      await this.learnWhereModelsRun(signal, model);
      if (mustStayHere(host, model, true)) return MONEY_STAYS_HERE;
    }
    const kinds = await keptFrom(host, model, this.carries(), signal);
    // After a stop Ollama may not have said yet that the model is here. Nothing is sent then either.
    if (kinds.length && !signal?.aborted) return new KeptBack(kinds, model).message;
    if (!this.egress.fromElsewhere) return;
    await this.learnWhereModelsRun(signal);
    const taint = this.policy.anyRead();
    if (!taint || runsHere(host, model)) return;
    const server = serverOf(host, model);
    const last = answeredBy(this.conversation.view.messages);
    // The model there was on the same server, so it has read it all.
    if (last && server !== undefined && server === serverOf(host, last)) return;
    // The owner decides on these names, so what can't be seen in them is written out.
    const [read, asked, place] = [taint, model, placeOf(host, model)].map(inOneLine);
    return `Nothing was sent: in the other window this conversation ${read}, and ${asked} runs ${place}. Choose the model you want with /model, this one or another, and send it again.`;
  }

  /**
   * The provider a custom command's turn sends this conversation to for the first time, or undefined: its file named
   * the model, and nobody chose it as /model does. Not the provider of the conversation's own model, nor one an earlier
   * command here named (its message is stored with the model, so a reopened conversation knows too).
   */
  private newToProvider(): string | undefined {
    const to = this.pins?.model && providerAway(this.config.host, this.model);
    if (!to || this.toldProviders.has(to)) return undefined;
    this.toldProviders.add(to);
    const commands = this.conversation.view.messages.map((m) => readPins((m as StoredMessage).pins)?.model);
    const known = [this.ownModel, ...commands].some(
      (model) => model && providerAway(this.config.host, routeModel(this.config, model)) === to,
    );
    return known ? undefined : to;
  }

  /**
   * Ask the heavy model for advice on a stuck turn and add it as a harness message; the turn stays on this session's
   * model. The request stands apart from the conversation (consult.ts), so the frozen prefix is untouched. A local
   * heavy model gets the GPU to itself, as for a handover, and the session's model has it back afterwards. Once a
   * turn: the strikes start again, and the next escalation hands over.
   */
  private async *consult(state: TurnState, signal?: AbortSignal): AsyncGenerator<AgentEvent> {
    const reason = state.pendingEscalation;
    state.pendingEscalation = undefined;
    if (reason === undefined) return;
    const heavy = yield* this.escalationTarget(state, signal);
    if (!heavy) return;
    state.consulted = true;
    state.strikes = 0;
    yield { type: 'notice', text: `Asked ${heavy} for advice (${reason}).`, tone: 'info' };
    const tokens = (t: string) => estimateTokens(t, { model: heavy });
    const budget = Math.min(CONSULT_TOKENS, Math.floor(this.budgetFor(heavy) / 2));
    const messages = consultMessages(this.conversation.view.messages, reason, budget, tokens);
    const local = ollamaLoads(heavy);
    if (local) await makeRoomFor(this.config.host, heavy, signal); // free the GPU before loading the big model
    const prevStep = this.nextStep;
    this.nextStep = 'consult';
    let advice: string | undefined;
    let failure: string | undefined;
    try {
      const { config, recorder } = this;
      advice = await standaloneText(
        {
          config,
          model: heavy,
          recorder,
          stallSec: config.watchdog.requestSec,
          carries: this.carries(),
          holdsMoney: this.holdsMoney,
        },
        messages,
        { maxTokens: 2048, signal },
      );
    } catch (e) {
      if (signal?.aborted) throw e;
      failure = (e as Error).message;
      // Handing the turn to a model that just said no would end it with the same error. A busy one may be free by then.
      state.heavyFailed = !hostedBusy(e, this.config, heavy);
    } finally {
      this.nextStep = prevStep;
      if (local) await untilStopped(signal, makeRoomFor(this.config.host, this.model)); // as in handBack
    }
    // A failed request (a bad key, the server down) is not the same as an empty answer: say what went wrong.
    if (failure !== undefined) {
      yield { type: 'notice', text: `Couldn't get advice from ${heavy}: ${failure}. The turn carries on as it was.` };
      return;
    }
    if (!advice?.trim()) {
      yield { type: 'notice', text: `${heavy} gave no advice, so the turn carries on as it was.` };
      return;
    }
    this.add({ role: 'user', kind: 'harness', content: adviceMessage(heavy, advice) });
    state.refused.reset();
  }

  /**
   * Hand the turn to the heavy model if a strike asked for it. Runs only between steps, once every tool call of the
   * step has its result: the summary made to fit the heavy model's window is a continuation of the history, and a
   * strict OpenAI-style server rejects one that ends on an unanswered tool call.
   */
  private async *handOver(state: TurnState, signal?: AbortSignal): AsyncGenerator<AgentEvent> {
    const reason = state.pendingEscalation;
    state.pendingEscalation = undefined;
    if (reason === undefined) return;
    const heavy = yield* this.escalationTarget(state, signal);
    if (!heavy) return;
    // Refused already this turn and the history hasn't shrunk since: don't ask for another summary.
    if (state.refusedHandover !== undefined && this.promptEstimate(heavy) >= state.refusedHandover) return;
    if (!(yield* this.makeRoomOn(heavy, state, signal))) {
      state.refusedHandover = this.promptEstimate(heavy);
      state.strikes = 0; // try again only after as many fresh failures, not on every one
      return;
    }
    state.escalated = true;
    const from = this.model;
    state.handedOverFrom = from;
    holdModel(this, heavy); // before its load, so that no scheduled run takes the place meanwhile
    await makeRoomFor(this.config.host, heavy, signal); // free the GPU before loading the big model
    if (signal?.aborted) return;
    this.awayFrom ??= from;
    this.model = heavy;
    state.refused.reset();
    yield { type: 'escalated', from, to: heavy, reason };
    yield* this.leaveOutUnseenPictures(signal);
  }

  /**
   * Make the conversation fit `model`'s window before the turn moves to it; false when it can't. The heavy model
   * often has a much smaller num_ctx (gpt-oss:20b 32768 against 131072 for the small default), and a history handed
   * over whole was silently truncated by Ollama (32K-token prompts measured, no cache reuse) and then failed to
   * compact there. So the summary is made on the current model, whose window holds the whole history and whose cache
   * is warm, sized for the target model's budget. Only messages change; the frozen prefix stays as it is.
   */
  private async *makeRoomOn(
    model: string,
    state: TurnState,
    signal?: AbortSignal,
  ): AsyncGenerator<AgentEvent, boolean> {
    if (this.fitsModel(model) || this.keepsTexts(model, this.promptEstimate(model))) return true;
    if (this.shortenedBefore || this.tooLongFor(model, this.conversation.view.messages).length) {
      yield* this.shortenForNext(model, state);
      if (this.fitsModel(model)) return true;
    }
    yield { type: 'compacting' };
    yield* this.compactAutomatically(signal, this.budgetFor(model));
    if (this.fitsModel(model)) return true;
    if (await this.trimToolOutput(1, signal)) yield { type: 'notice', text: TRIMMED_NOTICE };
    if (this.fitsModel(model)) return true;
    yield {
      type: 'notice',
      text: `Didn't hand this turn to ${model}: the conversation is bigger than its context (num_ctx ${numCtx(this.config, model)}). ${tunesWindow(this.config, model) ? 'Raise its context window with /tune' : 'Raise [context] for it'} or /compact.`,
    };
    return false;
  }

  /**
   * Run one step's tool calls in order. 'stop' ends the turn: the user said no, or cancelled. `cutOffAt` is what
   * stopped a reply that ran out of tokens, in which case its last call is the one that was cut off; `salvaged` says
   * that call is a write_file whose complete lines run as a normal call (see salvage.ts).
   */
  private async *runToolCalls(
    calls: ToolCall[],
    state: TurnState,
    opts: TurnOptions,
    cutOffAt?: LengthStop,
    salvaged?: Salvaged,
  ): AsyncGenerator<AgentEvent, 'stop' | undefined> {
    state.stepFailed = false;
    await this.learnWhereThisRuns(opts.signal);
    const cut = cutOffAt !== undefined && !salvaged;
    const runnable = cut ? calls.slice(0, -1) : calls;
    for (const [i, call] of runnable.entries()) {
      const salvage = call === calls[calls.length - 1] ? salvaged : undefined;
      if ((yield* this.runner.run(call, state, opts, salvage)) === 'stop') {
        // The model still has the text's calls after it, and can make one again as a real call in the next turn.
        for (const c of calls.slice(i + 1)) if (this.textCalls.has(c)) state.textNotRun(toolAsked(c, state.byName));
        // The call it stopped at has its result, so those without one never started.
        const rest = danglingResults(this.conversation.view.messages);
        this.add(...rest.map((result): StoredMessage => ({ ...result, unstarted: true })));
        return 'stop';
      }
    }
    if (cut) yield* this.runner.cutOff(calls[calls.length - 1], cutOffAt, state);
    // The turn is about to end for a message: the heavy model would be loaded for nothing.
    if (!opts.steering?.waits()) yield* this.escalate(state, opts.signal);
  }

  /** What the tool-call runner reads from this session, live, and the session's steps it calls back into. */
  private runnerHost(): ToolRunnerHost {
    const s = this;
    return {
      get id() {
        return s.id;
      },
      get cwd() {
        return s.cwd;
      },
      get config() {
        return s.config;
      },
      get mode() {
        return s.mode;
      },
      get model() {
        return s.model;
      },
      get settings() {
        return s.settings;
      },
      get auto() {
        return s.auto;
      },
      get planMode() {
        return s.planMode;
      },
      get plan() {
        return s.plan;
      },
      get allowedTools() {
        return s.allowedTools;
      },
      get searchOff() {
        return s.searchOff;
      },
      get ephemeral() {
        return s.ephemeral;
      },
      get unattended() {
        return s.unattended;
      },
      get background() {
        return s.background;
      },
      get actions() {
        return s.actions;
      },
      get openable() {
        return s.openable;
      },
      get allowed() {
        return s.allowed;
      },
      get unsandboxed() {
        return s.unsandboxed;
      },
      get egress() {
        return s.egress;
      },
      get labels() {
        return s.labels;
      },
      get policy() {
        return s.policy;
      },
      get history() {
        return s.history;
      },
      visibleTools: () => s.visibleTools(),
      approval: (tool, args, risk, egress, recovered) => s.needsApproval(tool, args, risk, { egress, recovered }),
      recovered: (call) => s.textCalls.has(call),
      unread: (call) => s.unreadArguments.get(call),
      ctx: (signal, approved) => s.ctx(signal, approved),
      runHook: (event, signal, payload) => s.runHook(event, signal, payload),
      sandboxesProjectCommands: () => s.sandboxesProjectCommands(),
      add: (message) => s.add(message),
      pruneImages: () => s.conversation.apply({ kind: 'rewrite', map: withoutOldImages }),
      strike: (state, reason, now) => s.strike(state, reason, now),
      markEdited: () => {
        s.turn.edited = true;
      },
      runAgent: (...a) => s.runAgent(...a),
      approvePlan: (plan, approve) => s.approvePlan(plan, approve),
      allowForProject: (rule) => s.allowForProject(rule),
    };
  }

  /** Run this project's hooks for one event; undefined when it has none, so nothing is spawned. */
  private async runHook(
    event: HookEvent,
    signal: AbortSignal,
    payload: Omit<Parameters<typeof runHooks>[2], 'cwd' | 'sessionId' | 'signal' | 'sandbox'>,
  ): Promise<Awaited<ReturnType<typeof runHooks>> | undefined> {
    if (!this.settings.hooks.some((h) => h.event === event)) return undefined;
    const outcome = await runHooks(this.settings.hooks, event, {
      cwd: this.cwd,
      sessionId: this.id,
      ...payload,
      signal,
      sandbox: this.sandboxesProjectCommands(),
      offline: this.policy.offline(),
    });
    // The model reads what it says, and a hook can print anything.
    if (outcome.block || outcome.context.length) this.labels.note(UNLABELLED);
    return outcome;
  }

  /**
   * Run the UserPromptSubmit hooks for a message. A turn does this itself; a front end calls it ahead of a turn
   * when it must know the message will be accepted before it does something it cannot take back (/retry and /edit
   * cut the conversation first), and passes the answer to run() as `hooked`.
   */
  async promptHook(input: string, signal: AbortSignal = new AbortController().signal): Promise<PromptHook> {
    if (this.ephemeral) return { outcome: undefined };
    const outcome = await this.runHook('UserPromptSubmit', signal, { prompt: input });
    // Stop kills a hook, so it couldn't block the message: the rule the tool runner has for a call.
    return { outcome, stopped: !!outcome && !outcome.block && signal.aborted };
  }

  /**
   * Whether hooks and configured checks (`afterEdit`, `verify`) run in the sandbox: in auto mode with it on and
   * available, nobody looks at what they do on each run, so they get the same profile as an unasked run_command.
   */
  private sandboxesProjectCommands(): boolean {
    return this.auto && this.config.sandbox && canSandbox;
  }

  /** Save an "always allow" rule for this project, and apply it to this session right away. */
  private allowForProject(rule: string) {
    saveRule(this.settings.key, rule);
    this.settings.rules.allow.push(rule);
  }
}

/** How long Ollama may take to say whether it has a model, in ms. */
const INSTALLED_LIMIT_MS = 5000;

/** The most of a window kept free for the reply (see replyRoom): the decode cap's default before it rose to 32768. */
const REPLY_ROOM = 8192;

/**
 * The most of a window kept free when a turn starts with the request for a summary: the 2048 tokens that may take, and
 * as many for its instruction and an estimate that is off. With a whole reply's room, a conversation that used its
 * window up to there (keepsTexts) was past it after one more reply. It was then summarized from a text cut to half the
 * room, which the server had to read anew.
 */
const SUMMARY_ROOM = 4096;

/** About the most tokens a summary takes in the conversation, for how much of it a compaction keeps beside it. */
const SUMMARY_SIZE = 1500;

/**
 * The least reasoning, in tokens, that is worth leaving out of a context of `budget` for the room. After a long paste,
 * with 2000 tokens of reasoning a step, taking any that was longer than a summary made up to 7 summaries in 27 steps,
 * and 14 steps of 15 went without the reasoning of the one before.
 */
const reasoningWorthRoom = (budget: number): number => Math.max(SUMMARY_SIZE, budget * 0.15);

/**
 * The share of the usual room that messages get when they are cut again for the same model, so the next cut is further
 * off. Measured over ten visits to a small model, with and without tool steps: at 0.9 it sees as much of a long message
 * as before and reads the fewest tokens in all; a deeper cut shows it less for little more.
 */
const CUT_AGAIN = 0.9;

/**
 * The decode cap for a turn step to `model` thinking at `think` (the level sent for that step), 0 for none.
 * watchdog.maxTokens guards the local model, where a runaway costs minutes of the Mac's decode time; at low and
 * medium llama-server also spends up to its reasoning budget before the reply, so the cap grows by that much and the
 * reply keeps its full room. A hosted model reasons long on purpose and fast: the cap only cut its thinking short, so
 * it goes without one and the provider's own output limit applies.
 */
export function decodeCap(limits: Config['watchdog'], model: string, think: ThinkLevel = 'off'): number {
  if (isHosted(model) || limits.maxTokens <= 0) return 0;
  return think === 'low' || think === 'medium' ? limits.maxTokens + LLAMA_THINK_BUDGET[think] : limits.maxTokens;
}

/** The history with old pictures pruned (pruneImages), or the same messages when none had to go. */
function withoutOldImages(messages: readonly StoredMessage[]): StoredMessage[] {
  const copy = [...messages];
  pruneImages(copy);
  return copy;
}
