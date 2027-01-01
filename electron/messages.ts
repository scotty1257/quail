import type { ConversationLists, ListedConversation } from '../src/engine/hub';
import type { AssistantNotice, KeeperState, Presence, SourceName } from '../src/keeper/types';
import { DEFAULT_PROVIDERS } from '../src/llm/providers';

/**
 * The messages between the desktop app's main process and its engine, the utility process that runs quail's
 * SessionHub. They cross Electron's parentPort by structured clone, so they are plain data. No import from the
 * `electron` package: the engine's core and its tests use these under plain Node.
 */

/**
 * How long the engine's shutdown may take before the engine exits anyway: five seconds for saving, and the ten that
 * remembering what was just said may take (CAPTURE_EXIT_MS in src/memory/capture.ts). It takes that long only when
 * something hangs, or when the app is quit within seconds of an answer. The engine exits through process.exit, which
 * runs quail's exit handlers; the main process waits longer than this before it kills the engine (SHUTDOWN_WAIT_MS in
 * engineproc.ts), so that exit always comes first. Here because both sides read it and this module is the one both
 * import.
 */
export const ENGINE_SHUTDOWN_GUARD_MS = 15_000;

/**
 * The controller kinds the main process needs from every conversation: an approval waiting or settled, a turn running
 * or finished. They drive the Dock badge, notifications and Quit's question, so the engine forwards these and no
 * others (never the model's words).
 */
export const ATTENTION_KINDS = [
  'approval.requested',
  'approval.answered',
  'approval.expired',
  'turn.started',
  'turn.ended',
] as const;

export type AttentionKind = (typeof ATTENTION_KINDS)[number];

/** What records now, as the menu-bar icon shows it (recordingNow in src/autonomy/state.ts). */
export type Recording = 'screen' | 'demonstration' | 'call' | 'live';
const RECORDINGS: readonly Recording[] = ['screen', 'demonstration', 'call', 'live'];

/**
 * How the assistant stands, for the menu-bar icon and its menu: whether it can be paused or resumed there, how many
 * cards wait and acts are held, and what records. `openAtLogin`: assistant.openAtLogin while the assistant is on.
 */
export interface AssistantSaid {
  state: KeeperState;
  waiting: number;
  held: number;
  /** Held acts that go out at a time, soonest first, with Stop for each in the menu (goingOf in engine-core.ts). */
  going: Going[];
  recording: Recording[];
  openAtLogin: boolean;
}

/** A held act as the menu bar shows it: when it goes out, and nothing of what it is. */
export interface Going {
  effect: number;
  due: number;
}

/**
 * How many held acts the menu lists of those that made a notification of their own: the page has all of them. Those a
 * trusted yes holds made none, so the menu lists every one of those.
 */
export const GOING_LISTED = 3;

/** The assistant switched off: what the main process holds until the engine says, and once the engine stopped. */
export const NO_ASSISTANT: Readonly<AssistantSaid> = {
  state: 'off',
  waiting: 0,
  held: 0,
  going: [],
  recording: [],
  openAtLogin: false,
};

/**
 * A notification the gate has let through (src/initiative/notices.ts: the day's limit, quiet hours, ten minutes between
 * two for cards). With `details` off, `notice` holds no title: it may show on a locked screen. `way`: with sound or
 * without. `row`: its row of `notices`, which the main process answers about with `noticed`.
 */
export interface NoticeSaid {
  notice: AssistantNotice;
  details: boolean;
  way: 'sound' | 'silent';
  row: number;
}

/** What the engine tells the main process. */
export type EngineToMain =
  /**
   * The engine is up. `notify` is ui.notify and ui.notifyAfter, which say when the main process should notify.
   * `openAtLogin` is AssistantSaid's, as config.toml says at the start; absent, it is off.
   */
  | { type: 'ready'; version: string; notify: { on: boolean; afterSeconds: number }; openAtLogin?: true }
  /** How the assistant stands, each time that changed. Nothing is told while it stays off. */
  | ({ type: 'assistant' } & AssistantSaid)
  | ({ type: 'notice' } & NoticeSaid)
  /** A Stop from a notification didn't stop it: it had gone out, or couldn't be stopped. The owner is told so. */
  | { type: 'stopFailed' }
  /** An attention frame from any conversation, with the folder it runs in (all a notification may name). */
  | { type: 'attention'; sessionId: string; cwd: string; controller: unknown }
  /**
   * The conversations that wait, run or hold a reply nobody has seen, whole each time one of them or a title changed:
   * what the menu-bar menu lists. Their titles are for that menu alone, which opens only on a click; a notification
   * shows on a locked screen and never has one.
   */
  | ({ type: 'conversations' } & ConversationLists)
  /** Shutdown finished: every conversation is saved and the database is closed, so the process may exit. */
  | { type: 'closed' };

/** No conversation in any list: what the main process holds until the engine says, and once the engine stopped. */
export const NO_CONVERSATIONS: Readonly<ConversationLists> = { waiting: [], running: [], unseen: [] };

/**
 * ui.notify and ui.notifyAfter as config.ts defaults them: what the main process uses until the engine's `ready` says,
 * and in place of a setting a `ready` carries malformed.
 */
export const DEFAULT_NOTIFY: Readonly<{ on: boolean; afterSeconds: number }> = { on: true, afterSeconds: 20 };

/**
 * The key variables the app keeps in the Keychain and hands the engine: each default provider's `apiKeyEnv`, then the
 * keys web search reads (src/tools/web.ts). One list, read by the Settings page's Keys section, the store and the
 * engine's `env` message, so the app can set no other variable in the engine (PATH, NODE_OPTIONS and DYLD_* least of
 * all). test/desktop-keys.test.ts fails when web.ts reads a key that is missing here.
 */
export const DESKTOP_KEY_NAMES: readonly string[] = [
  ...new Set([
    ...Object.values(DEFAULT_PROVIDERS).flatMap((p) => (p.apiKeyEnv ? [p.apiKeyEnv] : [])),
    'TINYFISH_API_KEY',
    'OLLAMA_API_KEY',
    'BRAVE_API_KEY',
    'FIRECRAWL_API_KEY',
  ]),
];

/** Whether a name is one of DESKTOP_KEY_NAMES. */
export function isDesktopKeyName(name: unknown): name is string {
  return typeof name === 'string' && /^[A-Z][A-Z0-9_]*$/.test(name) && DESKTOP_KEY_NAMES.includes(name);
}

/**
 * What the main process tells the engine. A `connect` carries one MessagePort: a window's end of its channel. A
 * `resumed` says the Mac woke from sleep, which the engine writes to engine.log. An `exit` ends an engine that is still
 * saving after a `shutdown`: it leaves at once, but by itself, so that it stops what it started. An `env` sets key
 * variables in the engine's process.env (a null deletes one), after a key is set or removed in Settings: quail reads
 * keys from process.env when it needs them, so no restart is needed.
 */
export type MainToEngine =
  | { type: 'connect' }
  | { type: 'shutdown' }
  | { type: 'exit' }
  | { type: 'resumed' }
  | { type: 'env'; vars: Record<string, string | null> }
  | AssistantAsked
  /** Where the owner is, by the idle time and the lock of the screen, each time that changed. */
  | ({ type: 'presence' } & Presence)
  /**
   * Whether macOS showed the notification of this row of `notices`. One it didn't, or that nobody answers for in 10
   * seconds, was no interruption.
   */
  | { type: 'noticed'; row: number; ok: boolean };

/**
 * What the owner did in the menu bar or in a notification. A notification only stops something (`takeBack` of what is
 * held) or makes quail quieter (`react` with `later` or `quiet` for the nudge `id`): none allows anything. Resume is the
 * menu's, at the Mac. `screen` comes with the feature that uses it, and does nothing yet.
 */
export interface AssistantAsked {
  type: 'assistant';
  do: AssistantDo;
  /** The act `takeBack` is for. */
  id?: number;
  reaction?: string;
}

export type AssistantDo = 'pause' | 'resume' | 'takeBack' | 'react' | 'screen';
const ASSISTANT_DOS: readonly AssistantDo[] = ['pause', 'resume', 'takeBack', 'react', 'screen'];
const PRESENCE_STATES: readonly Presence['state'][] = ['typing', 'pause', 'away', 'locked'];

/** Whether a controller kind is one the main process is told about. */
export function isAttentionKind(kind: unknown): kind is AttentionKind {
  return typeof kind === 'string' && (ATTENTION_KINDS as readonly string[]).includes(kind);
}

/**
 * A message from the main process, or undefined when it isn't one the engine knows. parentPort hands over whatever
 * was posted, so the engine reads it here rather than trusting its shape.
 */
export function asMainToEngine(data: unknown): MainToEngine | undefined {
  if (typeof data !== 'object' || data === null) return undefined;
  const type = (data as { type?: unknown }).type;
  if (type === 'connect' || type === 'shutdown' || type === 'exit' || type === 'resumed') return { type };
  if (type === 'assistant') return assistantAskedFrom(data as Record<string, unknown>);
  if (type === 'presence') return presenceFrom(data as Record<string, unknown>);
  if (type === 'noticed') return noticedFrom(data as Record<string, unknown>);
  if (type !== 'env') return undefined;
  const vars = envVarsFrom((data as { vars?: unknown }).vars);
  return vars ? { type, vars } : undefined;
}

const isId = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;
const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const isTime = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

/** The most a reaction may hold: a word of a few, from a button. */
const REACTION_CHARS = 40;

/** An `assistant` message, or undefined when any of its fields is wrong. A takeBack names its act. */
function assistantAskedFrom({ do: what, id, reaction }: Record<string, unknown>): AssistantAsked | undefined {
  if (!ASSISTANT_DOS.includes(what as AssistantDo)) return undefined;
  if (id !== undefined && !isId(id)) return undefined;
  if (what === 'takeBack' && id === undefined) return undefined;
  const isReaction = typeof reaction === 'string' && reaction.length <= REACTION_CHARS;
  if (reaction !== undefined && !isReaction) return undefined;
  return {
    type: 'assistant',
    do: what as AssistantDo,
    ...(id !== undefined && { id }),
    ...(isReaction && { reaction }),
  };
}

/** A `presence` message, or undefined when it can't be read whole: the engine then goes on taking the Mac for locked. */
function presenceFrom({ state, since, back }: Record<string, unknown>): MainToEngine | undefined {
  if (!PRESENCE_STATES.includes(state as Presence['state']) || !isTime(since)) return undefined;
  if (back !== undefined && !isTime(back)) return undefined;
  return { type: 'presence', state: state as Presence['state'], since, ...(back !== undefined && { back }) };
}

/** A `noticed` message, or undefined when it names no row or doesn't say yes or no: the engine's 10 seconds then run out. */
function noticedFrom({ row, ok }: Record<string, unknown>): MainToEngine | undefined {
  return isId(row) && typeof ok === 'boolean' ? { type: 'noticed', row, ok } : undefined;
}

/**
 * An `env` message's variables, or undefined when any of them is wrong: a name outside DESKTOP_KEY_NAMES or a value
 * that is neither a string nor null refuses the whole message, so a malformed one changes nothing.
 */
function envVarsFrom(value: unknown): Record<string, string | null> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const vars: Record<string, string | null> = {};
  for (const [name, v] of Object.entries(value)) {
    if (!isDesktopKeyName(name) || (typeof v !== 'string' && v !== null)) return undefined;
    vars[name] = v;
  }
  return vars;
}

/**
 * A message from the engine, or undefined when it isn't one the main process knows. It is the one door from the
 * engine, so every field is read by shape and only the message's own fields are kept: a malformed field must never
 * throw in the main process, which has no handler to catch it. A `ready` is still the engine being ready, so a
 * malformed version or notify setting takes a safe default rather than dropping it; an `attention` without a string
 * session and folder is dropped, and so is an entry of a list of conversations without them (it may have no title).
 * `controller` stays unknown, as Attention reads it.
 */
export function asEngineToMain(data: unknown): EngineToMain | undefined {
  if (typeof data !== 'object' || data === null) return undefined;
  const msg = data as Record<string, unknown>;
  switch (msg.type) {
    case 'ready':
      return {
        type: 'ready',
        version: typeof msg.version === 'string' ? msg.version : 'unknown',
        notify: notifyFrom(msg.notify),
        ...(msg.openAtLogin === true && { openAtLogin: true }),
      };
    case 'assistant':
      return { type: 'assistant', ...assistantSaidFrom(msg) };
    case 'stopFailed':
      return { type: 'stopFailed' };
    case 'notice': {
      const notice = noticeFrom(msg.notice);
      if (!notice || !isId(msg.row)) return undefined;
      // What can't be read is silent: a sound is the louder of the two.
      const way = msg.way === 'sound' ? 'sound' : 'silent';
      return { type: 'notice', notice, details: msg.details === true, way, row: msg.row };
    }
    case 'attention':
      if (typeof msg.sessionId !== 'string' || typeof msg.cwd !== 'string') return undefined;
      return { type: 'attention', sessionId: msg.sessionId, cwd: msg.cwd, controller: msg.controller };
    case 'conversations':
      return {
        type: 'conversations',
        waiting: listedFrom(msg.waiting),
        running: listedFrom(msg.running),
        unseen: listedFrom(msg.unseen),
      };
    case 'closed':
      return { type: 'closed' };
    default:
      return undefined;
  }
}

const KEEPER_STATES: readonly KeeperState[] = ['off', 'starting', 'working', 'paused', 'elsewhere'];

/** An `assistant` message's fields. A state that can't be read is `off`, which offers neither Pause nor Resume. */
function assistantSaidFrom(msg: Record<string, unknown>): AssistantSaid {
  const { state, waiting, held, going, recording } = msg;
  return {
    state: KEEPER_STATES.includes(state as KeeperState) ? (state as KeeperState) : 'off',
    waiting: isCount(waiting) ? waiting : 0,
    held: isCount(held) ? held : 0,
    going: goingFrom(going),
    recording: Array.isArray(recording) ? RECORDINGS.filter((r) => recording.includes(r)) : [],
    openAtLogin: msg.openAtLogin === true,
  };
}

/** The held acts of an `assistant` message, each one that names no act or no time left out. All of them: see goingOf. */
function goingFrom(value: unknown): Going[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry: unknown) => {
    if (typeof entry !== 'object' || entry === null) return [];
    const { effect, due } = entry as Record<string, unknown>;
    return isId(effect) && isTime(due) ? [{ effect, due }] : [];
  });
}

/** Every source by name, so that a notice can't name one there isn't. */
const SOURCE_NAMES: Record<SourceName, true> = {
  calendar: true,
  reminders: true,
  mail: true,
  messages: true,
  contacts: true,
  apps: true,
  screen: true,
  weather: true,
  pages: true,
  schedules: true,
  quail: true,
};
const isSource = (value: unknown): value is SourceName =>
  typeof value === 'string' && Object.hasOwn(SOURCE_NAMES, value);

type How = NonNullable<Extract<AssistantNotice, { what: 'failed' }>['how']>;
const HOWS: Record<How, true> = { again: true, late: true, over: true, replaced: true, unreadable: true };
const isHow = (value: unknown): value is How => typeof value === 'string' && Object.hasOwn(HOWS, value);

/**
 * A notice as the engine posted it, or undefined when its kind or a field its words or its buttons need is wrong. A
 * title that isn't text is left out, as it would be with details off.
 */
function noticeFrom(value: unknown): AssistantNotice | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const n = value as Record<string, unknown>;
  const title = typeof n.title === 'string' ? { title: n.title } : {};
  switch (n.what) {
    case 'waiting':
      return isId(n.count) ? { what: 'waiting', count: n.count, ...title } : undefined;
    case 'held':
      if (!isId(n.effect) || !isTime(n.due)) return undefined;
      return {
        ...{ what: 'held', effect: n.effect, due: n.due, ...title },
        ...(n.again === true && { again: true }),
        ...(n.screen === true && { screen: true }),
      };
    case 'unknown':
      return isId(n.effect) ? { what: 'unknown', effect: n.effect, ...title } : undefined;
    case 'failed': {
      // Without it the words would be those of another end, such as "ask again" for what may have gone out.
      if (!isId(n.effect) || (n.how !== undefined && !isHow(n.how))) return undefined;
      return { what: 'failed', effect: n.effect, ...title, ...(n.how !== undefined && { how: n.how }) };
    }
    case 'source':
      return isSource(n.source) ? { what: 'source', source: n.source } : undefined;
    case 'nudge': {
      const { nudge, kind, text, more, replaces } = n;
      if (!isId(nudge) || typeof kind !== 'string' || typeof n.title !== 'string' || typeof text !== 'string')
        return undefined;
      return {
        ...{ what: 'nudge', nudge, kind, title: n.title, text },
        ...(isCount(more) && { more }),
        ...(isId(replaces) && { replaces }),
      };
    }
    case 'digest':
      if (!isId(n.digest) || !isCount(n.count) || typeof n.events !== 'boolean') return undefined;
      if (n.day !== 'today' && n.day !== 'tomorrow') return undefined;
      return { what: 'digest', digest: n.digest, count: n.count, events: n.events, day: n.day };
    case 'mission':
      if (!isId(n.id) || (n.came !== 'done' && n.came !== 'back')) return undefined;
      return { what: 'mission', id: n.id, came: n.came, ...title };
    default:
      return undefined;
  }
}

/** One list of a `conversations` message, with only the entries that name a session and a folder. */
function listedFrom(value: unknown): ListedConversation[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry: unknown) => {
    if (typeof entry !== 'object' || entry === null) return [];
    const { sessionId, title, cwd } = entry as Record<string, unknown>;
    if (typeof sessionId !== 'string' || typeof cwd !== 'string') return [];
    return [{ sessionId, title: typeof title === 'string' ? title : null, cwd }];
  });
}

/** The notify settings a `ready` carries, each one that isn't well formed replaced by its default. */
function notifyFrom(value: unknown): { on: boolean; afterSeconds: number } {
  const { on, afterSeconds } = typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
  const validAfter = typeof afterSeconds === 'number' && Number.isFinite(afterSeconds) && afterSeconds >= 0;
  return {
    on: typeof on === 'boolean' ? on : DEFAULT_NOTIFY.on,
    afterSeconds: validAfter ? afterSeconds : DEFAULT_NOTIFY.afterSeconds,
  };
}
