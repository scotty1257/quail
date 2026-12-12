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

/** The session modes a client can open: code, chat (the personal assistant) and ask (one-shot answers). */
export const modeSchema = z.enum(['code', 'chat', 'ask']);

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
  }),
  'session.snapshot': z.strictObject({ sessionId }),
  'session.close': z.strictObject({ sessionId }),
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
} as const;

/** The method names a request may carry. */
export type Method = keyof typeof methodSchemas;

export const METHODS = Object.keys(methodSchemas) as Method[];
