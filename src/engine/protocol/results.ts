import type { z } from 'zod';
import type { EggLook } from '../../art/egglook';
import type { AssistantView, DigestView, EffectView, WishForm } from '../../interaction/assistant';
import type { CommandArgs, CommandCategory } from '../../interaction/commands';
import type { ContextBreakdown } from '../../interaction/contextview';
import type { SHOWN_IMAGE_MIMES } from '../../interaction/images';
import type { ModelChoice } from '../../interaction/models';
import type { MockupSummary, WidthName } from '../../mockup/limits';
import type { Scene } from '../../model3d/scene';
import type { Overview } from '../../money/figures';
import type { Account, Holding, ImportRecord, Preview, Rule, Transaction, WidgetPlace } from '../../money/types';
import type { ErrorCode } from './errors';
import type { PictureJobView, PictureView } from './frames';
import type { Method, modeSchema } from './intents';

/*
 * What each method's ok reply carries, beside its params in intents.ts. The engine's handlers (host.ts, hub.ts,
 * data.ts, voice.ts, viewerlink.ts) build replies against these types and the web client's request() returns them, so
 * one definition serves both ends and tsc catches a reply that drifts from what a page reads.
 *
 * Each restates only the fields a client reads: web/ may import only src/interaction and src/engine/protocol, not
 * src/store or src/memory, so a row type here is a structural subset of the server's own, and the server may send
 * more. They are type aliases, not interfaces, so a reply still passes as the `Record<string, unknown>` of a reply
 * frame. A client that must not trust a field (a file it saves, a scene it draws) still checks it at run time.
 */

type Mode = z.infer<typeof modeSchema>;

/**
 * How full the context is, for a client's meter: the tokens the conversation holds as the engine counts them (what
 * the terminal's status bar divides), the window it budgets for the session's model, and the count past which it
 * compacts before the next request.
 */
export type ContextFigures = { contextUsed: number; contextLimit?: number; contextCompactAt?: number };

/** A conversation's status line, as session.open and session.snapshot carry it. */
export type SessionStatus = ContextFigures & {
  sessionId: string;
  cwd: string;
  mode: Mode;
  model: string;
  title: string | null;
  auto: boolean;
  planMode: boolean;
  /**
   * 1.9: the conversation's thinking level and the levels its model takes, in scale order, as status.changed says
   * them, so a client draws its Thinking menu from the start rather than after the first change.
   */
  think?: boolean | 'low' | 'medium' | 'high';
  thinkLevels?: ('off' | 'low' | 'medium' | 'high')[];
};

/** The 3D viewer's scene and the mesh it draws, or nulls when no part is open. */
export type ViewerState = { scene: Scene | null; meshId: string | null };

/** session.snapshot: the status, whether a turn or command holds it, and the decisions waiting. */
export type SessionSnapshot = SessionStatus & {
  busy: boolean;
  /** 1.25: false while what holds it can't be stopped, as status.changed says it. */
  canStop?: boolean;
  pendingDecisions: string[];
  viewer?: ViewerState;
  /** 1.9: the conversation's mockups, without their pages, so a client that attaches late shows the Mockups pane. */
  mockups?: MockupSummary;
};

/** No snapshot: the conversation closed as it was attached. Its fields read as absent rather than unknown. */
type NoSnapshot = { [K in keyof SessionSnapshot]?: undefined };

/** session.attach: the snapshot, with `reset` when the frames that follow are a replay to fold from empty. */
export type AttachResult = (SessionSnapshot | NoSnapshot) & { reset?: true; generation?: string };

/**
 * session.open: the status and when to notify, with `resumed` when the saved conversation follows as frames. The hub
 * answers an open of a conversation it is already running with its attach reply instead.
 */
export type OpenResult =
  | (SessionStatus & { notify: { on: boolean; afterSeconds: number }; resumed?: boolean; generation?: string })
  | AttachResult;

/** A reply as request.outcome repeats it: the reply frame without its id. */
export type RequestOutcome =
  | { ok: true; result: Record<string, unknown> }
  | { ok: false; error: { code: ErrorCode; message: string } };

/** A running conversation, as session.live lists it. */
export type LiveSession = {
  sessionId: string;
  mode: Mode;
  model: string;
  title: string | null;
  cwd: string;
  busy: boolean;
  /** An approval or a question waits for the owner (1.19). */
  waiting: boolean;
  clients: number;
};

/** A slash command, as command.list sends it. */
export type CommandEntry = {
  name: string;
  aliases: string[];
  help: string;
  waitsForIdle: boolean;
  category: CommandCategory;
  args: CommandArgs;
  destination: string;
};

/**
 * A skill, custom command or MCP prompt that `/name` runs, as command.list's `own` list sends it (1.16). `help` is its
 * description alone; `source` says which kind, so a client can group them apart from the built-ins. `needsWords` (1.25)
 * says whether it waits for words after its name: a custom command whose template has a place for them, or an MCP prompt
 * with a required argument. A client can run any other as soon as its name is typed.
 */
export type OwnCommand = {
  name: string;
  help: string;
  source: 'skill' | 'command' | 'mcp';
  needsWords?: boolean;
};

/** A saved conversation, as sessions.list sends it. */
export type SessionRow = {
  id: string;
  mode: string;
  model: string;
  title: string | null;
  cwd: string;
  created: number;
  updated: number;
  /** One sentence about it, when the engine has more to say than the title does (src/interaction/describe.ts). */
  description?: string;
  /** When the owner pinned it to the top of the list (sessions.pin); absent when it is not pinned. */
  pinnedAt?: number;
  /** For a search's hit found in its messages: the text round the words, from the engine (searchSnippet). */
  snippet?: string;
  /** How many messages wait in it unsent (1.25); absent when none do. */
  waiting?: number;
};

/**
 * The messages that waited unsent in a conversation as it was deleted (1.25): their words and, when any had images, how
 * many each had, as queue.updated lists them.
 */
export type WaitedMessages = { sessionId: string; items: string[]; images?: number[] };

/** One saved conversation at a glance, as sessions.inspect sends it (src/interaction/describe.ts). */
export type SessionGlance = {
  session: SessionRow;
  /** The messages there are to read: what the owner typed and what the model answered. */
  messages: number;
  first?: string;
  last?: { role: 'user' | 'assistant'; text: string };
};

/** One memory (src/store/memory.ts MemoryRecord). */
export type MemoryRecord = {
  uid: string;
  text: string;
  kind: string;
  source: string;
  sessionId: string | null;
  sensitive: boolean;
  /** A list holds only active ones; memory.history gives any, and so says what became of a fact. */
  status: 'active' | 'superseded' | 'deleted';
  created: number;
};

/** One change to a memory, as memory.history sends it. */
export type MemoryEvent = {
  uid: string;
  op: string;
  at: number;
  origin: string;
  record: { text: string };
};

/** The synthesised profile: one paragraph per section. */
export type Profile = { sections: Record<string, string>; builtAt: number };

/** Someone or something the memories mention, with how many do. */
export type MemoryEntity = { id: number; name: string; kind: string; memories: number };

/**
 * A past conversation's summary, as episodes.list sends it. Memory keeps it after the conversation is deleted, and
 * syncs it to other machines: `saved` (1.25) says whether the conversation is here to open.
 */
export type Episode = { sessionId: string; title: string; summary: string; at: number; saved: boolean };

/** One setting, as config.fields sends it (src/config/fields.ts ConfigField, with its value). */
export type FieldWithValue = {
  key: string;
  section: string;
  label: string;
  help: string;
  kind: 'bool' | 'choice' | 'number' | 'text';
  choices?: string[];
  min?: number;
  max?: number;
  applies: 'now' | 'restart';
  value: unknown;
  /** False for a machine-only key, which only config.toml on the machine may change. */
  editable: boolean;
  /**
   * 1.25: what its saved value puts out of use, in the words config.set's `note` had, for a client that lost the answer
   * to its save. Absent when there is nothing of the kind.
   */
  note?: string;
};

/** One value of the /tune dialog (src/models/tune.ts TuneRow), 1.27. */
export type TuneRow = {
  key:
    | 'temperature'
    | 'topP'
    | 'topK'
    | 'minP'
    | 'presencePenalty'
    | 'repeatPenalty'
    /** These two change how the model loads, and only the desktop app may set them. */
    | 'ctxSize'
    | 'batchSize';
  group: 'Answering' | 'Loading';
  label: string;
  help: string;
  min: number;
  max: number;
  /** Whether it takes whole numbers only. */
  integer: boolean;
  /** The owner's value; absent when none is set. */
  value?: number;
  /** What applies now, in words: "0.2 in code mode", "65536 after a reload". */
  now: string;
  /** What the model's maker suggests; without `value` it is no one number to set. */
  maker?: { text: string; value?: number };
  /** Why this client can't change it. */
  locked?: string;
};

/** The /tune dialog of one model (src/models/tune.ts TuneView), 1.27. */
export type TuneView = {
  model: string;
  /** The model's name, short enough for a heading. */
  name: string;
  rows: TuneRow[];
  /** Whether the saved loading values wait for the model to load again. */
  reload: boolean;
};

/** One scheduled question (src/schedule/state.ts ScheduleRow), 1.30. */
export type ScheduleRow = {
  id: number;
  /** When it runs, as `quail schedule` takes it: "weekdays 8:00". */
  timing: string;
  /** The question on one line, cut at the length the form takes. */
  prompt: string;
  /** "next Mon 28 Dec, 08:00", or why it won't run. */
  next: string;
  /** "answered Fri 25 Dec, 08:01". */
  last: string;
  /** The conversation the last run saved, while it is there. */
  session?: string;
  /** It won't run, or its last run failed; `next` or `last` says why. */
  wrong: boolean;
  /** A run is going on. Nothing is sent when it ends: a client asks again. */
  running?: true;
  /** When the last run started, in ms, which tells it from the one before; absent when there was none. */
  started?: number;
};

/** One doctor check. */
export type DoctorCheck = { name: string; status: 'ok' | 'warn' | 'fail'; detail: string; fix?: string };

/**
 * One model's requests over the days asked for (src/telemetry/perf.ts ModelStats). `reuse` is left out (1.25) when
 * nothing reported what came from its cache. The cost (src/util/cost.ts RequestCost) is left out when no provider
 * reported one; with `costUnknown` it is the least the requests cost. `requests` counts those that asked for a reply
 * (1.28): a model with none, such as one that draws, has a cost and no other figures.
 */
export type ModelStatsRow = {
  model: string;
  backend: string;
  requests: number;
  reuse?: number;
  decodeTps: number;
  costUsd?: number;
  costUnknown?: true;
};

/** A project folder, as projects.list sends it. */
export type ProjectRow = {
  name: string;
  path: string;
  branch: string;
  dirty: boolean;
  /** When it was pinned, in ms, while it is (1.32). */
  pinnedAt?: number;
  /** The egg its owner chose for it (1.33). Left out for one that has the egg of its name. */
  egg?: EggLook;
  /** When its newest conversation, in any mode, was last active, in ms (1.32). Left out when it has none. */
  used?: number;
  /** The mode of its newest code or work conversation (1.32). Left out when it has neither. */
  mode?: 'code' | 'work';
};

/** What a card of the Projects page says of the folder at `path`, which is as it was asked for (1.32). */
export type ProjectGlance = {
  path: string;
  /**
   * Left out when the folder is in no repository, or in one above it that keeps none of its files, and when nobody can
   * say: it is gone, outside the engine's roots, or git failed or took too long. Without a `branch` the head is
   * detached. `changed` counts the files in this folder that are changed, staged or untracked.
   */
  git?: { branch?: string; changed: number };
  /** The conversations saved in this very folder, not in one below it, and the three newest of them. */
  total: number;
  conversations: SessionRow[];
};

/** One skill on the Extensions page (src/extensions/catalog.ts CatalogSkill). */
export type ExtensionSkillRow = {
  name: string;
  description: string;
  /** `user`, `claude`, `agents`, `plugin:<id>` or `project`: with the name, the skill's id for extensions.enable. */
  origin: string;
  source: 'user' | 'project' | 'plugin';
  file: string;
  enabled: boolean;
  active: boolean;
  editable: boolean;
  note?: string;
};

/** How one MCP server is running (src/mcp/index.ts McpStatus). */
export type McpServerStatus = {
  name: string;
  /** `starting`: its start hasn't finished, so a conversation opened now doesn't get its tools. */
  state: 'starting' | 'running' | 'failed' | 'stopped';
  error?: string;
  tools: number;
  resources: number;
  prompts: number;
  warnings: string[];
  server?: string;
};

/**
 * One MCP server on the Extensions page (src/extensions/catalog.ts CatalogServer): never an env or header value,
 * only their names. A browser's `error` is a generic sentence, since a server's stderr can hold a secret.
 */
export type ExtensionServerRow = {
  name: string;
  origin: string;
  transport: 'stdio' | 'http';
  summary: string;
  enabled: boolean;
  active: boolean;
  trust: boolean;
  envKeys: string[];
  headerKeys: string[];
  editable: boolean;
  state?: McpServerStatus['state'];
  error?: string;
  tools?: number;
  note?: string;
};

/** One Claude Code plugin on the Extensions page (src/extensions/catalog.ts CatalogPlugin). */
export type ExtensionPluginRow = {
  id: string;
  name: string;
  description: string;
  version: string;
  author?: string;
  enabled: boolean;
  counts: { skills: number; commands: number; agents: number; servers: number };
  problems: string[];
};

/**
 * The Extensions page. `canEdit` is whether this client may change anything (only the desktop app may);
 * `mcpAvailable` whether this engine runs MCP servers, so Restart servers means something (not on quail web).
 */
export type ExtensionsList = {
  skills: ExtensionSkillRow[];
  servers: ExtensionServerRow[];
  plugins: ExtensionPluginRow[];
  skippedPlugins: { id: string; reason: string }[];
  broken?: string;
  canEdit: boolean;
  mcpAvailable: boolean;
};

/** A config.toml MCP server's whole definition (src/mcp/transport.ts McpServerConfig), for its edit form. */
export type McpServerDefinition = {
  command?: string;
  url?: string;
  headers?: Record<string, string>;
  args?: string[];
  env?: Record<string, string>;
  inheritEnv?: boolean;
  cwd?: string;
  enabled?: boolean;
  trust?: boolean;
  permissions?: 'quail';
  sandbox?: boolean;
  startup_timeout?: number;
};

/** extensions.get: one skill's text, or (operator only) one config server's definition. */
export type ExtensionDetail =
  | { kind: 'skill'; name: string; description: string; body: string; file: string; editable: boolean }
  | { kind: 'server'; name: string; server: McpServerDefinition };

/** A holding of the Money page, with the name of what is held: a fund without a ticker (1.37) has its own. */
type HoldingRow = Holding & { name: string };

/** Methods whose reply says nothing beyond ok. */
type Empty = Record<string, never>;

/**
 * What came of something the owner did about the assistant (1.33), as a sentence to show. With `said` nothing was done
 * yet: it is what the owner would allow, by now or at this place. The page shows it, and sends it back when they press
 * again. A plain refusal is an `invalid` error with its sentence.
 */
export type AssistantTold = { text: string; said?: string };

/** The same about how loud something is (1.40). `tone` is the word that holds now: assistant.tone.end takes it back. */
export type ToneTold = AssistantTold & { tone?: number };

/** The same about a wish (1.40). Beside `said` is what quail understood, for the page to send back with `ok`. */
export type WantTold = AssistantTold & { understood?: WishForm };

/** The result of each method's ok reply. Every method in intents.ts has one (test/desktop-results.test.ts checks). */
export type MethodResults = {
  'session.open': OpenResult;
  'session.snapshot': SessionSnapshot;
  'session.share': { name: string; mime: string; text: string };
  'session.close': { closed: true };
  /**
   * `heading` says what the patch covers, or, with an empty patch, why there is none. `truncated` when later files
   * were left out to fit the frame.
   */
  'session.diff': { heading: string; patch: string; truncated?: true };
  /**
   * Names and counts only: the one text in it is the start of a tool result among the `largest`. `nothingToCompact` and
   * `hosted` (1.30) are for a button that runs /compact: it has nothing to do now, and what the summary costs.
   */
  'session.context': ContextBreakdown;
  'session.revise': { action: 'retry' | 'edit' | 'delete'; turn: number; later: number };
  /** `queued` when the message waits for the running turn, else the new turn's id. */
  'turn.submit': { turnId: string; queued?: undefined } | { queued: true; turnId?: undefined };
  /**
   * `unsent` (1.25): the command this stopped before its message was written, when the client that sent it has gone and
   * can't get it back with its own reply (a page that was loaded again). It is for the message box here, with why.
   * `asked` is the id its client gave that request: a page that made it, before its connection dropped, learns what
   * became of it from request.outcome and leaves this one out.
   */
  'turn.interrupt': {
    interrupted: boolean;
    unsent?: { text: string; images?: string[]; message: string; asked: string };
  };
  'session.setAuto': { auto: boolean; planMode: boolean; warning?: string };
  /** The recalled message, or `text: null` when none is queued under that name any more. */
  'queue.recall': { text: string; images?: string[] } | { text: null; images?: undefined };
  /**
   * The turn it started, or null when no message is queued under that name any more. For a command whose message was
   * not written before its engine stopped, the reply comes once it is. With `next` (1.29) a turn runs, and the message
   * goes in at its next step: the turn it starts has no id yet.
   */
  'queue.send': { turnId: string | null; next?: true };
  'decision.answer': { accepted: true };
  /**
   * `commands` are the built-ins. `own` (1.16) are the owner's skills, custom commands and MCP prompts, in the
   * terminal's /help order: the user's and plugins' always, and the project's for the conversation `sessionId` names.
   */
  'command.list': { commands: CommandEntry[]; own?: OwnCommand[] };
  /**
   * `turn` when the command became a turn (a custom command, a skill, an MCP prompt), and `turnId` (1.25) that turn's
   * id, unless it waits in the queue, also of a conversation that closed before the command's message was written.
   */
  'command.invoke': { ran: true; turn?: true; turnId?: string };
  /** False when no copy waits under that id: it was said already. */
  'copy.done': { accepted: boolean };
  'session.attach': AttachResult;
  /** The reply that request was given, or null when the hub knows of none under that id in that conversation (1.25). */
  'request.outcome': { reply: RequestOutcome | null };
  /**
   * `userName` (1.22) is what the owner's config says to call them; left out when it is not set. `notify` (1.25) is
   * ui.notify and ui.notifyAfter, for every conversation; an older engine leaves it out.
   */
  'session.live': {
    sessions: LiveSession[];
    roots: string[];
    /** The conversations with a reply their owner has not seen, open or not (1.30); left out when there are none. */
    unseen?: string[];
    userName?: string;
    notify?: { on: boolean; afterSeconds: number };
  };
  'prompt.answer': { accepted: true };
  'sessions.list': { sessions: SessionRow[] };
  'sessions.inspect': SessionGlance;
  'sessions.rename': { renamed: true };
  'sessions.pin': { pinned: boolean };
  'sessions.seen': { seen: true };
  /**
   * `waited` (1.25) has an entry for each conversation deleted with messages waiting: nothing else has them now, but
   * for DELETED_KEPT_MS request.outcome repeats them to the client that asked. After that it says `waitedGone`.
   */
  'sessions.delete': { deleted: number; waited?: WaitedMessages[]; waitedGone?: true };
  /** Newest first, as many as fit in one frame. `more` (1.24) is how many older ones were left out, when any were. */
  'memory.list': { memories: MemoryRecord[]; more?: number };
  'memory.add': { memory: MemoryRecord };
  /** Undefined when the memory changed under the edit and there was nothing left to change. */
  'memory.edit': { memory: MemoryRecord | undefined };
  'memory.forget': { forgotten: boolean };
  'memory.restore': { restored: boolean };
  'memory.undo': { notice: string };
  'memory.history': { memory: MemoryRecord; events: MemoryEvent[] };
  'memory.people': { people: MemoryEntity[] };
  'memory.profile': { profile: Profile | null };
  'episodes.list': { episodes: Episode[] };
  /**
   * The todo as the list has it after the change, which wins over what a card assumed, and when the change was made, by
   * the clock of the event frames' `at`: a list card in a later frame knows better.
   */
  'todos.set': { todo: { id: number; text: string; due?: string; done: boolean }; at: number };
  'config.fields': { fields: FieldWithValue[] };
  /**
   * `note` says what else the save changes (a saved voice the new speech engine can't use, and what it uses instead) and
   * what it doesn't reach (a conversation where web search was turned off), in sentences to show after "Saved.".
   */
  'config.set': { saved: true; applies: 'now' | 'restart'; note?: string };
  /** 1.39: the level a new conversation starts at and the levels its model takes, as OpenResult says them. */
  'thinking.get': Required<Pick<OpenResult, 'think' | 'thinkLevels'>>;
  'thinking.set': Required<Pick<OpenResult, 'think' | 'thinkLevels'>>;
  /** The rows as they are after what was asked. `note` is a sentence to show, such as how the reload went. */
  'tune.get': { view: TuneView; note?: string };
  'tune.set': { view: TuneView; note?: string };
  'tune.reload': { view: TuneView; note?: string };
  /** `null` on a computer that can't run any. `examples` are times that can be typed, for the form to show. */
  'schedules.list': { schedules: ScheduleRow[] | null; examples: string[] };
  /** Added, with what to know about it in sentences; or what is wrong with each text, to show beside its field. */
  'schedules.add': { note: string } | { refused: { when?: string; question?: string } };
  /**
   * `started` is when the run before this one began, read as this one was asked for: a client whose list is older would
   * else take a run it had not heard of for the new one.
   */
  'schedules.run': { note: string; started?: number };
  'schedules.remove': { note: string };
  /**
   * The Money page (1.36). Amounts are cents, signed as in the params. `overview` is null while there is no account.
   * `usual` is what each category took a month on average over the three whole months before the one shown, largest
   * first, and empty when there are no three. `invested` is what all holdings were worth by day; it has no point for a
   * day on which one of them has no value. Like `overview.netWorth` it has one point a month before the last ten years.
   */
  'money.overview': {
    overview: Overview | null;
    layout: WidgetPlace[];
    usual: { category: string; cents: number }[];
    invested: { on: string; cents: number }[];
  };
  /** Newest first, at most 100. `total` is how many the filter finds, `next` the `before` of the next page, if any. */
  'money.transactions': { rows: Transaction[]; total: number; next?: { on: string; id: number } };
  /** How many of the rows named changed. A rule can have changed others too, so read the list again. */
  'money.edit': { changed: number };
  /** False when it was no transfer (any more). */
  'money.unpair': { done: boolean };
  /** False when the two weren't split from each other, or one is gone or in another transfer by now. */
  'money.pair': { done: boolean };
  /** `signsKept`: the kind changed sides, and the imported transactions still have the sign of the old one. */
  'money.account.save': { account: Account; signsKept?: true };
  /** False when it was gone already. */
  'money.account.remove': { removed: boolean };
  /** The account with its latest balance, which is another one when an earlier day's was set. */
  'money.balance': { account: Account };
  'money.budget': { category: string; cents: number | null };
  /** As it was saved, with the symbol that was found for what was typed, and its name. */
  'money.holding.save': HoldingRow;
  /** The holding that was removed. */
  'money.holding.remove': HoldingRow;
  'money.rules': { rules: Rule[] };
  /** The rules that are left. */
  'money.rule.remove': { rules: Rule[] };
  /** How many different parts are there. */
  'money.upload': { received: number };
  /**
   * Every row counts in `fresh` or `known`. A statement too long for one frame has only its first rows in `read.rows`
   * and its first skipped lines in both lists; `leftOut` then says how many more there are.
   */
  'money.preview': Pick<Preview, keyof Preview> & { leftOut?: { rows: number; skipped: number } };
  /** No `importId`, so nothing to undo, when the statement held nothing new. */
  'money.import': { importId?: number; added: number };
  /** The latest imports that can still be undone, newest first, at most 20. */
  'money.imports': { imports: ImportRecord[] };
  /** How many transactions went; those that another import gave too stay. */
  'money.undo': { removed: number };
  /** How many transactions got a category to accept or change, or why no model was asked, in a sentence. */
  'money.suggest': { suggested: number } | { refused: string };
  'money.layout': { layout: WidgetPlace[] };
  'doctor.run': { checks: DoctorCheck[]; markdown: string };
  'stats.get': { days: number; models: ModelStatsRow[] };
  /** `incomplete` when a hosted catalogue could not be read, so the list may be missing models. */
  'models.list': { models: ModelChoice[]; defaults: Record<string, string>; incomplete?: true };
  /** `note` is the sentence to show: what was unloaded, and what the next message does. */
  'models.unload': { note: string };
  'files.complete': { paths: string[] };
  'projects.list': { projects: ProjectRow[] };
  'projects.clone': { project: { name: string; path: string } };
  'projects.remove': { removed: true };
  /** One for each path asked about, in the same order. */
  'projects.glance': { projects: ProjectGlance[] };
  'projects.pin': { pinned: boolean };
  'projects.egg': { egg: EggLook | null };
  'extensions.list': ExtensionsList;
  'extensions.get': ExtensionDetail;
  'extensions.skill.save': { saved: true; file: string };
  'extensions.skill.delete': { deleted: true };
  /** Saved to config.toml; it reaches the servers on extensions.restart, and new conversations after that. */
  'extensions.mcp.save': { saved: true; applies: 'restart' };
  'extensions.mcp.remove': { removed: true };
  'extensions.enable': { enabled: boolean };
  'extensions.restart': { servers: McpServerStatus[] };
  /** The mesh's id and size; its bytes follow as one binary message. */
  'viewer.mesh': { meshId: string; bytes: number };
  /** The picture's fingerprint, size and kind (sniffed from its bytes); its bytes follow as one binary message. */
  'image.read': { imageId: string; bytes: number; mime: (typeof SHOWN_IMAGE_MIMES)[number] };
  'viewer.snapshot': { accepted: true };
  'viewer.camera': Empty;
  'viewer.clip': Empty;
  'viewer.select': Empty;
  /** The flag added, changed or taken off. */
  'viewer.flag': { id: number };
  'voice.transcribe.start': { clipId: string };
  'voice.transcribe.append': Empty;
  'voice.transcribe.finish': { text: string };
  'voice.transcribe.cancel': Empty;
  /** Base64 of a 24 kHz mono 16-bit WAV. */
  'voice.synthesize': { wav: string };
  'mockup.html': { html: string; width: WidthName };
  'mockup.picture': { accepted: true };
  'mockup.open': Empty;
  'mockup.pick': Empty;
  'mockup.point': Empty;
  /** Saved; or a file is already there, and the pane asks before it sends overwrite. */
  'mockup.keep': { kept: true; path: string } | { exists: true; path: string };
  /**
   * `leftOut` is how many rows of the page had no room in one frame: each that is there is whole, and those that are
   * not come once the ones before them are dealt with.
   */
  'assistant.get': { view: AssistantView; leftOut?: number };
  /** `more` when there may be older ones: ask again with the id of the last one here as `before`. */
  'assistant.receipts': { receipts: EffectView[]; more?: true };
  'assistant.answer': AssistantTold;
  'assistant.reply': AssistantTold;
  'assistant.takeBack': AssistantTold;
  'assistant.sendNow': AssistantTold;
  'assistant.settle': AssistantTold;
  'assistant.again': AssistantTold;
  'assistant.wrong': AssistantTold;
  'assistant.pause': AssistantTold;
  'assistant.resume': AssistantTold;
  'assistant.notNow': AssistantTold;
  'assistant.allow': AssistantTold;
  'assistant.renew': AssistantTold;
  'assistant.end': AssistantTold;
  'assistant.goOn': AssistantTold;
  'assistant.refresh': AssistantTold;
  'assistant.permission': AssistantTold;
  'assistant.setUp': AssistantTold;
  'assistant.mailSetup': AssistantTold;
  'assistant.phone': AssistantTold;
  'assistant.nudge.react': ToneTold;
  'assistant.nudge.draft': AssistantTold;
  'assistant.want.add': WantTold;
  'assistant.want.end': AssistantTold;
  'assistant.tone.set': ToneTold;
  'assistant.tone.end': AssistantTold;
  /** No `digest`: there is none yet, or none before that one. `leftOut` as in assistant.get, of its `lines`. */
  'assistant.digest': { digest?: DigestView; leftOut?: number };
  /**
   * The newest first. `more`: there are older ones, for which one frame has no room. `jobs` are those of the `pictures`
   * frame, and `missing` the whole paths of the files that drawing needs and that aren't there. `folder` is where the
   * pictures are kept, with `~` for the home folder.
   */
  'pictures.list': {
    pictures: PictureView[];
    jobs: PictureJobView[];
    missing: string[];
    folder: string;
    more?: true;
  };
  /** It is in the line. The `pictures` frame and pictures.list say what became of it. */
  'pictures.draw': { jobId: string };
  'pictures.again': { jobId: string };
  /** False when it had ended. One that is drawn ends a moment later. */
  'pictures.stop': { stopped: boolean };
  /** False when there was none. */
  'pictures.remove': { removed: boolean };
  /** The picture's fingerprint, size and kind (sniffed from its bytes); its bytes follow as one binary message. */
  'pictures.read': { imageId: string; bytes: number; mime: (typeof SHOWN_IMAGE_MIMES)[number] };
};

/** What an ok reply to `M` carries. */
export type MethodResult<M extends Method> = MethodResults[M];
