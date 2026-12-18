import type { HubConnection, SessionHub } from '../src/engine/hub';
import type { Frame } from '../src/engine/protocol/frames';
import { pngOf } from './fake-viewer';

type ReplyFrame = Extract<Frame, { kind: 'reply' }>;
type RequestFrame = Extract<Frame, { kind: 'request' }>;
type Controller = NonNullable<Extract<Frame, { kind: 'event' }>['controller']>;

let nextRequest = 0;

/** A 1280×800 desktop page's picture, as the pane sends it: 1024×640 pixels. */
export const PICTURE_PNG = pngOf(1024, 640);
export const PICTURE_OUTLINE = 'Page 1280 × 800 px\n  heading 1 "Sign in"\n  button "Sign in"';

/**
 * How a fake pane answers a picture request: at once; never; after `lateMs`; twice; by going away; with its own
 * error; with an unscaled 1280×975 PNG; or with something that isn't a PNG. The ways a real pane fails.
 */
export type PaneBehaviour = 'answer' | 'never' | 'late' | 'twice' | 'disconnect' | 'error' | 'unscaled' | 'notPng';

export interface FakeMockupPaneOptions {
  behaviour?: PaneBehaviour;
  png?: string;
  outline?: string;
  /** The page's height the pane measured, sent with a picture. Default 800, a 1280×800 page; undefined sends none. */
  contentHeight?: number;
  /** The error an 'error' pane sends. */
  error?: string;
  /** How long a 'late' pane waits before it answers. Default 20 s, past the engine's 15 s timeout. */
  lateMs?: number;
}

/**
 * A hub client that follows a session as the browser's Mockups pane does: it records every frame it receives, sends
 * the pane's methods, and answers picture requests as `o.behaviour` says (`answerReplies` holds the engine's replies).
 */
export class FakeMockupPane {
  readonly frames: Frame[] = [];
  readonly conn: HubConnection;
  /** The picture requests it saw, in order. */
  readonly requests: { pictureId: string; set: string; letter: string }[] = [];
  readonly answerReplies: ReplyFrame[] = [];
  sessionId = '';

  constructor(
    hub: SessionHub,
    private readonly o: FakeMockupPaneOptions = {},
  ) {
    this.conn = hub.attach({ send: (frame) => this.receive(frame) });
  }

  /** Sends a picture answer under this id, as the pane would (`extra` overrides fields). */
  async answer(pictureId: string, extra: Record<string, unknown> = {}): Promise<ReplyFrame> {
    const reply = await this.mockup('mockup.picture', {
      pictureId,
      png: this.o.png ?? PICTURE_PNG,
      contentHeight: 'contentHeight' in this.o ? this.o.contentHeight : 800,
      outline: this.o.outline ?? PICTURE_OUTLINE,
      ...extra,
    });
    this.answerReplies.push(reply);
    return reply;
  }

  private receive(frame: Frame): void {
    this.frames.push(frame);
    if (frame.kind !== 'event' || frame.controller?.kind !== 'mockup.picture.requested') return;
    const { pictureId, set, letter } = frame.controller;
    this.requests.push({ pictureId, set, letter });
    // A real pane answers after drawing, never inside the engine's own send.
    void Promise.resolve().then(() => this.respond(pictureId));
  }

  private async respond(pictureId: string): Promise<void> {
    switch (this.o.behaviour ?? 'answer') {
      case 'answer':
        await this.answer(pictureId);
        return;
      case 'never':
        return;
      case 'late':
        setTimeout(() => void this.answer(pictureId), this.o.lateMs ?? 20_000);
        return;
      case 'twice':
        await this.answer(pictureId);
        await this.answer(pictureId);
        return;
      case 'disconnect':
        this.conn.detach();
        return;
      case 'error':
        await this.answer(pictureId, {
          png: undefined,
          contentHeight: undefined,
          error: this.o.error ?? 'this browser does not let quail read the picture',
        });
        return;
      case 'unscaled':
        await this.answer(pictureId, { png: pngOf(1280, 975) });
        return;
      case 'notPng':
        await this.answer(pictureId, { png: Buffer.from('GIF89a not a png at all').toString('base64') });
        return;
    }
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
