import type { ConversationLists, ListedConversation } from '../src/engine/hub';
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

/** What the engine tells the main process. */
export type EngineToMain =
  /** The engine is up. `notify` is ui.notify and ui.notifyAfter, which say when the main process should notify. */
  | { type: 'ready'; version: string; notify: { on: boolean; afterSeconds: number } }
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
  | { type: 'env'; vars: Record<string, string | null> };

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
  if (type !== 'env') return undefined;
  const vars = envVarsFrom((data as { vars?: unknown }).vars);
  return vars ? { type, vars } : undefined;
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
      };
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
