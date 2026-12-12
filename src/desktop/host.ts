import { statSync } from 'node:fs';
import type { AgentEvent, ApprovalAnswer, ApprovalRequest, Session } from '../agent/session';
import { type Config, type Mode, routeModel } from '../config';
import { acceptedAnswers } from '../interaction/approvals';
import { COMMAND_DESCRIPTORS } from '../interaction/commands';
import { replayFrames } from '../interaction/replay';
import { cancelCapture, captureNotice, flushCapture, scheduleCapture } from '../memory/capture';
import { createSession } from '../modes';
import { autoModeWarning } from '../startup';
import * as store from '../store/db';
import type { ToolResult } from '../tools/registry';
import { DecisionBroker } from './broker';
import type { ErrorCode } from './protocol/errors';
import type { Frame } from './protocol/frames';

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
  /** Every frame the host emits (replies and events). The caller hands them to the transport. */
  send: (frame: Frame) => void;
  /** Defaults to a broker with no deadline, whose expired decisions (when one is set) are reported as approval.expired. */
  broker?: DecisionBroker;
}

type ErrorBody = { code: ErrorCode; message: string };

/** What a request produced: a result, or an error. `after` runs once the reply is sent (a turn starts then). */
type Served = { ok: true; result: Record<string, unknown>; after?: () => void } | { ok: false; error: ErrorBody };

/** One turn in flight: its id, the signal that interrupts it, and the promise that settles when it has ended. */
interface RunningTurn {
  turnId: string;
  controller: AbortController;
  done: Promise<void>;
}

/** The one conversation this host serves. */
interface Live {
  session: Session;
  /** Event frames sent so far for this session; the next one carries seq + 1. */
  seq: number;
  /** Turns started so far; the next turn is `t${turns + 1}`. */
  turns: number;
  turn?: RunningTurn;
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
  private readonly send: (frame: Frame) => void;
  private readonly broker: DecisionBroker;
  private live?: Live;

  constructor(o: HostOptions) {
    this.config = o.config;
    this.send = o.send;
    this.broker =
      o.broker ??
      new DecisionBroker({
        onExpired: ({ sessionId, decisionId }) =>
          this.emitControllerFor(sessionId, { kind: 'approval.expired', decisionId }),
      });
  }

  /** Serve one request. Always sends exactly one reply for frame.requestId, ok or error, and never throws. */
  async handle(frame: RequestFrame): Promise<void> {
    let served: Served;
    try {
      served = await this.serve(frame);
    } catch (e) {
      served = {
        ok: false,
        error: { code: 'unavailable', message: `The helper could not finish that: ${messageOf(e)}` },
      };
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
    this.forget(live);
  }

  private async serve(frame: RequestFrame): Promise<Served> {
    if (frame.method === 'session.open') return this.open(frame.params);
    if (frame.method === 'command.list') {
      return ok({
        commands: COMMAND_DESCRIPTORS.map((d) => ({
          name: d.name,
          aliases: [...d.aliases],
          help: d.help,
          waitsForIdle: d.waitsForIdle,
          category: d.category,
          args: d.args,
          destination: d.destination,
        })),
      });
    }
    const live = this.liveFor(frame.params.sessionId);
    if (!live) return notFound();
    switch (frame.method) {
      case 'session.snapshot':
        return this.snapshot(live);
      case 'session.close':
        return this.close(live);
      case 'turn.submit':
        return this.submit(live, frame.params.text);
      case 'turn.interrupt':
        return this.interrupt(live);
      case 'session.setAuto':
        return this.setAuto(live, frame.params.auto);
      case 'decision.answer':
        return this.decide(live.session.id, frame.params);
      case 'queue.recall':
      case 'command.invoke':
        return unavailableYet();
    }
  }

  private open(params: Extract<RequestFrame, { method: 'session.open' }>['params']): Served {
    if (this.live) return busy('A conversation is already open in this helper. Close it before opening another.');
    if (!isDirectory(params.cwd)) {
      return failure('notFound', `The folder ${params.cwd} does not exist. Choose an existing folder.`);
    }
    const resumed = resumedSession(params);
    if (resumed === null)
      return failure('notFound', `No session matches ${params.resume}. Check the id and try again.`);

    const mode: Mode = params.mode ?? savedMode(resumed?.mode) ?? 'chat';
    const model = routeModel(this.config, params.model ?? resumed?.model ?? this.config.models[mode]);
    const session = createSession({
      config: this.config,
      mode,
      cwd: params.cwd,
      model,
      id: resumed?.id,
      messages: resumed?.messages,
      title: resumed?.title,
      egress: resumed?.egress,
      pinned: resumed?.pinned,
      summary: resumed?.summary,
    });
    const live: Live = { session, seq: 0, turns: 0 };
    this.live = live;
    // auto and planMode go with the reply because the app has to show auto mode from the start: with autoApprove
    // set, code mode edits files without an approval. Later changes arrive as `mode` events.
    const reply = {
      sessionId: session.id,
      mode: session.mode,
      model: session.model,
      title: session.title,
      auto: session.auto,
      planMode: session.planMode,
      // The app posts its own notifications; these say when it should (see the app's NotifyPrefs).
      notify: { on: this.config.ui.notify, afterSeconds: this.config.ui.notifyAfter },
    };
    if (!resumed) return ok(reply);
    // The earlier conversation follows the reply as event frames, so the app window shows it. They go after the
    // reply, which the app needs first to know the session id.
    return ok({ ...reply, resumed: true }, () => {
      for (const item of replayFrames(session.messages, session.tools)) {
        // replayFrames only emits turn lines, which read the same under the protocol's Controller type; its
        // approval lines are never in a replay, so the wider ControllerLine choices type never reaches the app.
        this.sendEvent(live, item.body as { event: AgentEvent } | { controller: Controller }, item.turnId);
      }
    });
  }

  private snapshot(live: Live): Served {
    const { session } = live;
    return ok({
      sessionId: session.id,
      mode: session.mode,
      model: session.model,
      title: session.title,
      auto: session.auto,
      planMode: session.planMode,
      busy: live.turn !== undefined,
      pendingDecisions: this.broker.pending(session.id),
    });
  }

  private submit(live: Live, text: string): Served {
    if (live.turn) return busy('A turn is already running. Wait for it to finish, or interrupt it.');
    live.turns += 1;
    const turn: RunningTurn = { turnId: `t${live.turns}`, controller: new AbortController(), done: Promise.resolve() };
    live.turn = turn;
    // The reply goes out before the turn starts, so the app always sees the turn's id before its first event.
    return ok({ turnId: turn.turnId }, () => {
      turn.done = this.runTurn(live, turn, text);
    });
  }

  private interrupt(live: Live): Served {
    const turn = live.turn;
    if (!turn) return ok({ interrupted: false });
    turn.controller.abort();
    this.broker.cancelAll(live.session.id);
    return ok({ interrupted: true });
  }

  /**
   * Turns auto mode on or off, as shift+tab does in the terminal, and tells the app with a mode event. Refused while
   * an approval waits: the terminal allows the waiting request when auto goes on, and a switch in the app must never
   * answer an approval by itself. The reply carries the terminal's sandbox warning when auto goes on.
   */
  private setAuto(live: Live, auto: boolean): Served {
    const { session } = live;
    if (this.broker.pending(session.id).length > 0) {
      return busy('An approval is waiting. Answer it, then change auto mode.');
    }
    session.auto = auto;
    if (auto) session.planMode = false;
    const warning = autoModeWarning(session);
    return ok({ auto: session.auto, planMode: session.planMode, ...(warning ? { warning } : {}) }, () =>
      this.emitEvent(live, live.turn?.turnId, { type: 'mode', planMode: session.planMode, auto: session.auto }),
    );
  }

  private decide(sessionId: string, params: { decisionId: string; answer: unknown }): Served {
    const result = this.broker.answer(sessionId, params.decisionId, params.answer);
    if (result.ok) return ok({ accepted: true });
    return failure(result.code, result.message);
  }

  private async close(live: Live): Promise<Served> {
    await this.retire(live);
    await flushCapture(live.session.id);
    this.emitController(live, undefined, { kind: 'session.closed', sessionId: live.session.id, outcome: 'closed' });
    this.forget(live);
    return ok({ closed: true });
  }

  /** Runs one turn to its end and reports how it ended. Never rejects: a failure is a notice and an error outcome. */
  private async runTurn(live: Live, turn: RunningTurn, text: string): Promise<void> {
    const { turnId } = turn;
    cancelCapture(live.session.id);
    this.emitController(live, turnId, { kind: 'turn.started', turnId, input: text });
    let outcome: 'done' | 'interrupted' | 'error' = 'done';
    try {
      const events = live.session.run(text, {
        signal: turn.controller.signal,
        approve: (req) => this.approve(live, turn, req),
        interactive: true,
      });
      for await (const event of events) this.emitEvent(live, turnId, projectEvent(event));
      outcome = turn.controller.signal.aborted ? 'interrupted' : 'done';
    } catch (e) {
      outcome = 'error';
      this.emitEvent(live, turnId, { type: 'notice', text: messageOf(e) });
    }
    if (live.turn === turn) live.turn = undefined;
    this.emitController(live, turnId, { kind: 'turn.ended', turnId, outcome });
    // Facts about the owner are saved a little after the turn, unless another turn starts first (memory.capture).
    scheduleCapture(live.session.config, live.session, (saved) =>
      this.emitEvent(live, undefined, { type: 'notice', text: captureNotice(saved.length) }),
    );
  }

  /**
   * The engine's approval hook. Offers exactly the terminal's answers, and returns only what the broker accepts from
   * them. An interrupt, a close or a lost app settles it 'no' inside the broker; otherwise it waits
   * for the user, however long they take.
   *
   * Once the turn is interrupted it answers 'no' without asking: some engine paths (automatic checks, plans,
   * subagents) can still reach here, and a fresh prompt for a turn the user stopped could be clicked through.
   */
  private async approve(live: Live, turn: RunningTurn, req: ApprovalRequest): Promise<ApprovalAnswer> {
    if (turn.controller.signal.aborted) return 'no';
    const { turnId } = turn;
    const choices = acceptedAnswers(req);
    const { decisionId, answer } = this.broker.open({ sessionId: live.session.id, turnId, offered: choices });
    this.emitController(live, turnId, {
      kind: 'approval.requested',
      decisionId,
      tool: req.tool.name,
      label: req.label,
      risk: req.risk,
      ...optional({ preview: req.preview, reason: req.reason, rule: req.rule, agent: req.agent }),
      ...(choices.includes('edit') && typeof req.args.command === 'string' ? { command: req.args.command } : {}),
      choices,
    });
    const settled = await answer;
    this.emitController(live, turnId, { kind: 'approval.answered', decisionId, answer: settled });
    return settled;
  }

  /** Stops a running turn, settles its decisions 'no', and waits for it to end, so the session can be saved. */
  private async retire(live: Live): Promise<void> {
    const running = live.turn;
    running?.controller.abort();
    this.broker.cancelAll(live.session.id);
    await running?.done;
    live.session.save();
  }

  private forget(live: Live): void {
    if (this.live === live) this.live = undefined;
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

  private sendEvent(live: Live, body: { event: AgentEvent } | { controller: Controller }, turnId?: string): void {
    live.seq += 1;
    const frame = {
      kind: 'event' as const,
      sessionId: live.session.id,
      seq: live.seq,
      ...(turnId === undefined ? {} : { turnId }),
      ...body,
    };
    this.send(frame as EventFrame);
  }

  private reply(requestId: string, served: Served): void {
    if (served.ok) this.send({ kind: 'reply', requestId, ok: true, result: served.result });
    else this.send({ kind: 'reply', requestId, ok: false, error: served.error });
  }
}

/**
 * The event as the app receives it. A tool result drops `display` (ANSI colour codes the app can't use) and an output
 * over OUTPUT_LIMIT_CHARS is cut and marked `truncated`. Every other event passes through unchanged.
 */
export function projectEvent(event: AgentEvent): AgentEvent {
  if (event.type !== 'tool_end') return event;
  const { display: _display, ...result } = event.result;
  if (result.output.length <= OUTPUT_LIMIT_CHARS) return { ...event, result };
  const cut: ToolResult & { truncated: true } = {
    ...result,
    output: result.output.slice(0, OUTPUT_LIMIT_CHARS),
    truncated: true,
  };
  return { ...event, result: cut };
}

/**
 * The saved session a session.open names, or undefined when it names none. `null` means it named one that doesn't
 * exist. `continue` is looked up only when `resume` is absent, as the CLI does.
 */
function resumedSession(params: Extract<RequestFrame, { method: 'session.open' }>['params']) {
  if (params.resume !== undefined) return store.loadSession(params.resume) ?? null;
  if (params.continue) return store.latestSession(params.mode, params.cwd);
  return undefined;
}

/** The saved mode when it is one a client can open; anything else falls back to chat. */
function savedMode(mode: string | undefined): Mode | undefined {
  return mode === 'code' || mode === 'chat' || mode === 'ask' ? mode : undefined;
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

function ok(result: Record<string, unknown>, after?: () => void): Served {
  return { ok: true, result, after };
}

function failure(code: ErrorCode, message: string): Served {
  return { ok: false, error: { code, message } };
}

function notFound(): Served {
  return failure('notFound', 'No open conversation has that session id. Open a session first.');
}

function busy(message: string): Served {
  return failure('busy', message);
}

function unavailableYet(): Served {
  return failure('unavailable', 'Not available in this version of the helper yet.');
}
