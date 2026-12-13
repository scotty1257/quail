import { z } from 'zod';

/**
 * The answer to an approval: a plain verb, a note the model should read instead, or the command with the user's
 * edits. Mirrors ApprovalAnswer in src/agent/events.ts.
 */
export const answerSchema = z.union(
  [
    z.enum(['yes', 'always', 'project', 'no']),
    z.strictObject({ feedback: z.string() }),
    z.strictObject({ edit: z.record(z.string(), z.unknown()) }),
  ],
  { error: 'must be yes, always, project, no, {"feedback": text} or {"edit": object}' },
);

/**
 * The session modes a client can open: code, work (documents and research in a project folder, with code mode's
 * approvals), chat (the personal assistant) and ask (one-shot answers).
 */
export const modeSchema = z.enum(['code', 'work', 'chat', 'ask']);

const sessionId = z.string().min(1);
const decisionId = z.string().min(1);

/** An absolute path: the helper never resolves a relative one against its own working directory. */
const absolutePath = z.string().refine((path) => path.startsWith('/'), 'must be an absolute path');

/**
 * The params of each client → helper method. Every object is strict: a field the method doesn't name is an error,
 * so a client can't smuggle a shell command or a filesystem path into a method that has none.
 */
export const methodSchemas = {
  'session.open': z.strictObject({
    cwd: absolutePath,
    mode: modeSchema.optional(),
    resume: z.string().min(1).optional(),
    continue: z.boolean().optional(),
    model: z.string().min(1).optional(),
    /** 1.1: today's briefing, as `quail today`: a chat whose first turn is the briefing the engine gathers. */
    today: z.boolean().optional(),
  }),
  'session.snapshot': z.strictObject({ sessionId }),
  /**
   * The whole conversation as a document to send to someone: the file `/export` writes, as a web page or Markdown.
   * Read-only. The reply is `{ name, mime, text }`, or `tooLarge` when the document would not fit in one frame.
   */
  'session.share': z.strictObject({ sessionId, format: z.enum(['html', 'markdown']) }),
  'session.close': z.strictObject({ sessionId }),
  /**
   * 1.3: change an idle conversation at a message the owner typed, named by the `turn` number its turn.started
   * carried. `retry` runs the last message again (`turn`, when given, must be the last); `edit` sends `text` in the
   * message's place; `delete` removes it. Each takes everything after the message with it. The reply is
   * `{ action, turn, later }`; a transcript.reset and the conversation that is left follow as events.
   */
  'session.revise': z.strictObject({
    sessionId,
    action: z.enum(['retry', 'edit', 'delete']),
    turn: z.number().int().positive().optional(),
    text: z.string().optional(),
  }),
  'turn.submit': z.strictObject({
    sessionId,
    text: z.string(),
    images: z.array(z.string()).optional(),
    /** While a turn runs, queue the message to run after it instead of answering busy (1.1). */
    queue: z.boolean().optional(),
  }),
  'turn.interrupt': z.strictObject({ sessionId }),
  /** Auto mode on or off, the terminal's shift+tab. */
  'session.setAuto': z.strictObject({ sessionId, auto: z.boolean() }),
  'queue.recall': z.strictObject({ sessionId }),
  'decision.answer': z.strictObject({ sessionId, decisionId, answer: answerSchema }),
  'command.list': z.strictObject({}),
  'command.invoke': z.strictObject({ sessionId, line: z.string() }),
  /**
   * Hub (1.1): follow a conversation the hub is running, from the frame after `afterSeq`. The reply is a snapshot;
   * the missed frames follow it, or, when the hub no longer holds them, `reset: true` and a replay of the saved
   * conversation.
   */
  'session.attach': z.strictObject({ sessionId, afterSeq: z.number().int().nonnegative() }),
  /** Hub (1.1): the conversations running in the hub now. */
  'session.live': z.strictObject({}),
  /** Hub (1.1): the owner's answer to a prompt.requested; null cancels it. */
  'prompt.answer': z.strictObject({ sessionId, promptId: z.string().min(1), value: z.string().nullable() }),
  ...dataMethodSchemas(),
} as const;

/**
 * The data methods behind the web pages (1.1, hub only): sessions, memory, settings and diagnostics. Each is a thin
 * call into a function the terminal already uses (src/desktop/data.ts). Destructive ones (sessions.delete,
 * memory.forget) are plain requests: the client asks the owner first.
 */
function dataMethodSchemas() {
  const uid = z.string().min(1);
  return {
    'sessions.list': z.strictObject({
      mode: z.string().min(1).optional(),
      query: z.string().optional(),
      limit: z.number().int().min(1).max(500).optional(),
    }),
    /** 1.3: one saved conversation at a glance (its row, a message count, its first and last messages). Read-only. */
    'sessions.inspect': z.strictObject({ sessionId }),
    'sessions.rename': z.strictObject({ sessionId, title: z.string().min(1).max(200) }),
    'sessions.delete': z.strictObject({ sessionIds: z.array(sessionId).min(1).max(100) }),
    'memory.list': z.strictObject({
      kind: z.string().min(1).optional(),
      query: z.string().optional(),
      entity: z.number().int().nonnegative().optional(),
    }),
    'memory.add': z.strictObject({ text: z.string().min(1).max(2000) }),
    'memory.edit': z.strictObject({ uid, text: z.string().min(1).max(2000) }),
    'memory.forget': z.strictObject({ uid }),
    'memory.restore': z.strictObject({ uid }),
    'memory.undo': z.strictObject({}),
    'memory.history': z.strictObject({ uid }),
    'memory.people': z.strictObject({}),
    'memory.profile': z.strictObject({ rebuild: z.boolean().optional() }),
    'episodes.list': z.strictObject({ query: z.string().optional() }),
    'config.fields': z.strictObject({}),
    'config.set': z.strictObject({ key: z.string().min(1), value: z.union([z.string(), z.number(), z.boolean()]) }),
    'doctor.run': z.strictObject({}),
    'stats.get': z.strictObject({ days: z.number().int().min(1).max(365).optional() }),
    'models.list': z.strictObject({}),
    'files.complete': z.strictObject({ sessionId, prefix: z.string().max(500) }),
    'projects.list': z.strictObject({}),
    'projects.clone': z.strictObject({ url: z.string().min(1).max(2000), name: z.string().min(1).max(64).optional() }),
    'projects.remove': z.strictObject({ name: z.string().min(1).max(64) }),
  };
}

/** The method names a request may carry. */
export type Method = keyof typeof methodSchemas;

export const METHODS = Object.keys(methodSchemas) as Method[];
