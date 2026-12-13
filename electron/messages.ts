/**
 * The messages between the desktop app's main process and its engine, the utility process that runs quail's
 * SessionHub. They cross Electron's parentPort by structured clone, so they are plain data. No import from the
 * `electron` package: the engine's core and its tests use these under plain Node.
 */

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
  /** Shutdown finished: every conversation is saved and the database is closed, so the process may exit. */
  | { type: 'closed' };

/** What the main process tells the engine. A `connect` carries one MessagePort: a window's end of its channel. */
export type MainToEngine = { type: 'connect' } | { type: 'shutdown' };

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
  return type === 'connect' || type === 'shutdown' ? { type } : undefined;
}
