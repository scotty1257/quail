import type { HubConnection, SessionHub } from '../src/engine/hub';
import type { Frame } from '../src/engine/protocol/frames';

type ReplyFrame = Extract<Frame, { kind: 'reply' }>;
type RequestFrame = Extract<Frame, { kind: 'request' }>;
type Controller = NonNullable<Extract<Frame, { kind: 'event' }>['controller']>;

let nextRequest = 0;

/**
 * A hub client that follows a session as the browser's Mockups pane does: it records every frame it receives and
 * sends the pane's methods. Picture answers come with Task 4's behaviours.
 */
export class FakeMockupPane {
  readonly frames: Frame[] = [];
  readonly conn: HubConnection;
  sessionId = '';

  constructor(hub: SessionHub) {
    this.conn = hub.attach({ send: (frame) => this.frames.push(frame) });
  }

  /** The mockups.changed bodies it was sent, oldest first. */
  changes(): Extract<Controller, { kind: 'mockups.changed' }>[] {
    return this.frames.flatMap((f) =>
      f.kind === 'event' && f.controller?.kind === 'mockups.changed' ? [f.controller] : [],
    );
  }

  /** Follows a conversation from its start; resolves to the attach reply's result. */
  async attach(sessionId: string): Promise<Record<string, unknown>> {
    this.sessionId = sessionId;
    const reply = await this.call('session.attach', { sessionId, afterSeq: 0 });
    if (!reply.ok) throw new Error(`attach: ${reply.error.message}`);
    return reply.result;
  }

  /** Sends one request and resolves to the engine's reply to it. */
  async call(method: string, params: Record<string, unknown>): Promise<ReplyFrame> {
    nextRequest += 1;
    const frame = { kind: 'request', requestId: `m${nextRequest}`, method, params } as RequestFrame;
    await this.conn.handle(frame);
    const reply = this.frames.find((f): f is ReplyFrame => f.kind === 'reply' && f.requestId === frame.requestId);
    if (!reply) throw new Error(`no reply for ${method}`);
    return reply;
  }

  /** A mockup method under the followed session. */
  mockup(method: string, params: Record<string, unknown>): Promise<ReplyFrame> {
    return this.call(method, { sessionId: this.sessionId, ...params });
  }
}
