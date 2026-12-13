import type { ControllerLine, Frame as ReplayFrame, TranscriptState } from '../../src/interaction/blocks';
import { EMPTY_TRANSCRIPT } from '../../src/interaction/blocks';
import { reduce } from '../../src/interaction/reduce';
import type { Scene } from '../../src/model3d/scene';
import type { Connection, EventFrame, MethodParams } from './connection';

type Controller = NonNullable<EventFrame['controller']>;
export type PendingDecision = Extract<Controller, { kind: 'approval.requested' }>;
export type PromptRequest = Extract<Controller, { kind: 'prompt.requested' }>;

/** The status line: what the terminal shows under the input. */
export interface StatusLine {
  mode: 'code' | 'chat' | 'ask';
  model: string;
  auto: boolean;
  planMode: boolean;
  think?: boolean | 'low' | 'medium' | 'high';
  title?: string | null;
  /** A turn is running. */
  busy: boolean;
  /** Tokens the last model request sent: how full the context is. */
  contextUsed?: number;
  /** The conversation's folder, which a notification names by its last part. */
  cwd?: string;
  /** ui.notify: whether the owner wants to hear when quail needs them. */
  notify?: boolean;
  /** ui.notifyAfter: a reply slower than this many seconds is worth a notification. */
  notifyAfter?: number;
}

/** One conversation as the page shows it. Immutable: applyFrame returns a new state, or the same one for a repeat. */
export interface ConversationState {
  transcript: TranscriptState;
  status: StatusLine;
  /** Approvals waiting for an answer, oldest first. */
  pending: PendingDecision[];
  /** A slash command's question (pick or confirm), while it waits. */
  prompt?: PromptRequest;
  /** Messages waiting to run after the current turn. */
  queue: string[];
  /** Markdown slash commands printed, newest last; display only. */
  outputs: string[];
  /** The newest tool result in full, which /output shows. */
  lastOutput?: { name: string; label: string; text: string };
  /** The last seq folded. */
  lastSeq: number;
  /**
   * The 3D viewer's scene and the id of the mesh it is drawn over, both null with no part open (or one a deny rule
   * keeps from clients); undefined until the engine said. From viewer.scene, which is never replayed, and from the
   * open and attach replies, which carry the current one.
   */
  viewer?: ViewerState;
}

export interface ViewerState {
  scene: Scene | null;
  meshId: string | null;
}

export function emptyConversation(status?: Partial<StatusLine>): ConversationState {
  return {
    transcript: EMPTY_TRANSCRIPT,
    status: { mode: 'chat', model: '', auto: false, planMode: false, busy: false, ...status },
    pending: [],
    queue: [],
    outputs: [],
    lastSeq: 0,
  };
}

/**
 * Folds one event frame into a conversation. The transcript goes through the same reducer as the terminal and the
 * Mac app (src/interaction/reduce.ts), so all three draw the same blocks; the rest (approvals, prompts, the queue,
 * the status line) is what only a live client needs. A frame at or below lastSeq is a repeat after a reconnect and
 * changes nothing. The first frame of an empty conversation sets where its numbering starts, because a replay after
 * a reset begins partway through the hub's sequence.
 */
export function applyFrame(s: ConversationState, f: EventFrame): ConversationState {
  if (f.seq <= s.lastSeq) return s;
  const base = s.lastSeq === 0 ? { ...s.transcript, lastSeq: f.seq - 1 } : s.transcript;
  const line = (f.event ? { seq: f.seq, event: f.event } : { seq: f.seq, controller: f.controller }) as ReplayFrame;
  const next: ConversationState = { ...s, transcript: reduce(base, line), lastSeq: f.seq };
  if (f.event?.type === 'tool_end') {
    const { name, label, result } = f.event;
    return { ...next, lastOutput: { name, label, text: result.output } };
  }
  if (f.event?.type === 'request') {
    return { ...next, status: { ...next.status, contextUsed: f.event.promptTokens } };
  }
  if (f.event?.type === 'mode') {
    return { ...next, status: { ...next.status, auto: f.event.auto, planMode: f.event.planMode } };
  }
  return f.controller ? applyController(next, f.controller) : next;
}

function applyController(s: ConversationState, c: Controller): ConversationState {
  switch (c.kind) {
    case 'turn.started':
      return { ...s, status: { ...s.status, busy: true } };
    case 'turn.ended':
      return { ...s, status: { ...s.status, busy: false }, pending: [] };
    case 'approval.requested':
      return { ...s, pending: [...s.pending.filter((p) => p.decisionId !== c.decisionId), c] };
    case 'approval.answered':
    case 'approval.expired':
      return { ...s, pending: s.pending.filter((p) => p.decisionId !== c.decisionId) };
    case 'prompt.requested':
      return { ...s, prompt: c };
    case 'prompt.closed':
      return s.prompt?.promptId === c.promptId ? { ...s, prompt: undefined } : s;
    case 'queue.updated':
      return { ...s, queue: c.items };
    case 'status.changed':
      return {
        ...s,
        status: { ...s.status, mode: c.mode, auto: c.auto, planMode: c.planMode, model: c.model, think: c.think },
      };
    case 'command.output':
      return { ...s, outputs: [...s.outputs, c.markdown] };
    case 'viewer.scene':
      return { ...s, viewer: { scene: c.scene, meshId: c.meshId } };
    default:
      return s;
  }
}

/** The status fields a session.open or session.attach reply carries. */
/** The open reply's `notify: {on, afterSeconds}`; nothing for a field that is missing or malformed. */
function notifyAfterFrom(notify: unknown): { notify?: boolean; notifyAfter?: number } {
  const n = notify as { on?: unknown; afterSeconds?: unknown } | undefined;
  return {
    ...(typeof n?.on === 'boolean' ? { notify: n.on } : {}),
    ...(typeof n?.afterSeconds === 'number' && n.afterSeconds >= 0 ? { notifyAfter: n.afterSeconds } : {}),
  };
}

/**
 * A reply's `viewer: { scene, meshId }`; undefined when missing or not that shape. The engine checked the scene against
 * its schema before it sent it, as it does for viewer.scene events, so the page doesn't parse it again (and so bundles
 * no zod, whose eval probe the page's policy would refuse).
 */
function viewerFrom(result: Record<string, unknown>): { viewer?: ViewerState } {
  const v = result.viewer as { scene?: unknown; meshId?: unknown } | undefined;
  if (!v || typeof v !== 'object') return {};
  const sceneOk = v.scene === null || (typeof v.scene === 'object' && v.scene !== undefined);
  const meshOk = v.meshId === null || typeof v.meshId === 'string';
  if (!sceneOk || !meshOk) return {};
  return { viewer: { scene: v.scene as Scene | null, meshId: v.meshId as string | null } };
}

function statusFrom(result: Record<string, unknown>): Partial<StatusLine> {
  const pick = <T>(key: string, ok: (v: unknown) => boolean) => (ok(result[key]) ? { [key]: result[key] as T } : {});
  return {
    ...pick<StatusLine['mode']>('mode', (v) => v === 'code' || v === 'chat' || v === 'ask'),
    ...pick<string>('model', (v) => typeof v === 'string'),
    ...pick<boolean>('auto', (v) => typeof v === 'boolean'),
    ...pick<boolean>('planMode', (v) => typeof v === 'boolean'),
    ...pick<string | null>('title', (v) => typeof v === 'string' || v === null),
    ...pick<boolean>('busy', (v) => typeof v === 'boolean'),
    ...pick<string>('cwd', (v) => typeof v === 'string'),
    ...notifyAfterFrom(result.notify),
  };
}

/**
 * Every conversation the page has open, kept current from the connection's event frames. It follows each one, so a
 * reconnect attaches it again from its last seq; a reply that says `reset` starts it over from empty before the
 * replay folds in.
 */
export class Conversations {
  private readonly states = new Map<string, ConversationState>();
  private readonly resetCounts = new Map<string, number>();
  private readonly listeners = new Set<() => void>();

  constructor(private readonly connection: Connection) {
    connection.onEvent((frame) => {
      const state = this.states.get(frame.sessionId) ?? emptyConversation();
      const next = applyFrame(state, frame);
      if (next !== state || !this.states.has(frame.sessionId)) this.set(frame.sessionId, next);
    });
  }

  get(sessionId: string): ConversationState | undefined {
    return this.states.get(sessionId);
  }

  /** How many times a conversation was rebuilt from a replay. */
  resets(sessionId: string): number {
    return this.resetCounts.get(sessionId) ?? 0;
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** Opens a conversation (new, resumed or continued) and follows it; resolves with its session id. */
  async open(params: MethodParams<'session.open'>): Promise<string> {
    const result = await this.connection.request('session.open', params);
    const sessionId = String(result.sessionId);
    const known = this.states.get(sessionId);
    this.set(sessionId, known ?? { ...emptyConversation(statusFrom(result)), ...viewerFrom(result) });
    this.follow(sessionId);
    return sessionId;
  }

  /** Follows a conversation the hub is already running (another tab's, or one reopened from a link). */
  async attach(sessionId: string): Promise<void> {
    this.follow(sessionId);
    this.attached(
      sessionId,
      await this.connection.request('session.attach', { sessionId, afterSeq: this.lastSeq(sessionId) }),
    );
  }

  submit(sessionId: string, text: string, o: { queue?: boolean; images?: string[] } = {}) {
    return this.connection.request('turn.submit', { sessionId, text, ...o });
  }

  private follow(sessionId: string): void {
    this.connection.follow(sessionId, {
      lastSeq: () => this.lastSeq(sessionId),
      attached: (result) => this.attached(sessionId, result),
    });
  }

  private lastSeq(sessionId: string): number {
    return this.states.get(sessionId)?.lastSeq ?? 0;
  }

  private attached(sessionId: string, result: Record<string, unknown>): void {
    const status = statusFrom(result);
    if (result.reset === true) {
      this.resetCounts.set(sessionId, this.resets(sessionId) + 1);
      this.set(sessionId, { ...emptyConversation(status), ...viewerFrom(result) });
      return;
    }
    const state = this.states.get(sessionId) ?? emptyConversation();
    this.set(sessionId, { ...state, status: { ...state.status, ...status }, ...viewerFrom(result) });
  }

  private set(sessionId: string, state: ConversationState): void {
    this.states.set(sessionId, state);
    for (const fn of this.listeners) fn();
  }
}

export type { ControllerLine };
