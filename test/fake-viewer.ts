import { crc32, deflateSync } from 'node:zlib';
import type { HubConnection, SessionHub } from '../src/desktop/hub';
import type { Frame } from '../src/desktop/protocol/frames';

type ReplyFrame = Extract<Frame, { kind: 'reply' }>;
type RequestFrame = Extract<Frame, { kind: 'request' }>;
type Controller = NonNullable<Extract<Frame, { kind: 'event' }>['controller']>;

/** A whole PNG of `width`×`height` black grey pixels, base64: a real file, CRCs and all. */
export function pngOf(width: number, height: number): string {
  const chunk = (type: string, data: Buffer) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // bit depth; colour type 0 (grey) and the rest stay 0
  const rows = Buffer.alloc(height * (width + 1)); // each row: filter byte 0, then a byte per pixel
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(rows)),
    chunk('IEND', Buffer.alloc(0)),
  ]).toString('base64');
}

/** A 1024×768 PNG, base64: what a viewer that draws a snapshot sends back. */
export const SNAPSHOT_PNG = pngOf(1024, 768);

/**
 * How a fake viewer answers a snapshot request: at once; never; after `lateMs`; twice; by going away; or with its own
 * error. These are the ways a real viewer in a browser tab fails.
 */
export type ViewerBehaviour = 'answer' | 'never' | 'late' | 'twice' | 'disconnect' | 'error';

export interface FakeViewerOptions {
  behaviour?: ViewerBehaviour;
  png?: string;
  visible?: { name: string; share: number }[];
  hiddenFlags?: number[];
  /** The error an 'error' viewer sends. */
  error?: string;
  /** How long a 'late' viewer waits before it answers. Default 20 s, past the engine's 15 s timeout. */
  lateMs?: number;
  /** The most bytes one binary message may carry to this client; leave out for a client that takes no binary. */
  maxBinaryBytes?: number;
}

let nextRequest = 0;

/**
 * A hub client that follows a session and answers snapshot requests the way the browser's viewer pane does, with
 * switches for the ways that goes wrong. It records every frame and binary message it receives, in order (`log`),
 * and the engine's reply to each answer it sent (`answerReplies`).
 */
export class FakeViewer {
  readonly log: (Frame | { binary: Uint8Array })[] = [];
  /** The snapshot requests it saw, in order. */
  readonly requests: { snapshotId: string; numbers: string }[] = [];
  readonly answerReplies: ReplyFrame[] = [];
  readonly conn: HubConnection;
  private sessionId = '';
  private readonly o: FakeViewerOptions;

  constructor(hub: SessionHub, o: FakeViewerOptions = {}) {
    this.o = o;
    this.conn = hub.attach({
      send: (frame) => this.receive(frame),
      ...(o.maxBinaryBytes !== undefined
        ? { sendBinary: (bytes: Uint8Array) => this.log.push({ binary: bytes }), maxBinaryBytes: o.maxBinaryBytes }
        : {}),
    });
  }

  /** The frames it received, without the binary messages. */
  get frames(): Frame[] {
    return this.log.filter((f): f is Frame => 'kind' in f);
  }

  /** The binary messages it received. */
  get binaries(): Uint8Array[] {
    return this.log.flatMap((f) => ('binary' in f ? [f.binary] : []));
  }

  /** The viewer.scene bodies it was sent, oldest first. */
  scenes(): Extract<Controller, { kind: 'viewer.scene' }>[] {
    return this.frames.flatMap((f) =>
      f.kind === 'event' && f.controller?.kind === 'viewer.scene' ? [f.controller] : [],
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
    const frame = { kind: 'request', requestId: `v${nextRequest}`, method, params } as RequestFrame;
    await this.conn.handle(frame);
    const reply = this.frames.find((f): f is ReplyFrame => f.kind === 'reply' && f.requestId === frame.requestId);
    if (!reply) throw new Error(`no reply for ${method}`);
    return reply;
  }

  /** Sends a snapshot answer under this id, as the pane would (`extra` overrides fields). */
  async answer(snapshotId: string, extra: Record<string, unknown> = {}): Promise<ReplyFrame> {
    const reply = await this.call('viewer.snapshot', {
      sessionId: this.sessionId,
      snapshotId,
      png: this.o.png ?? SNAPSHOT_PNG,
      visible: this.o.visible ?? [{ name: 'f1', share: 0.3 }],
      hiddenFlags: this.o.hiddenFlags ?? [],
      ...extra,
    });
    this.answerReplies.push(reply);
    return reply;
  }

  private receive(frame: Frame): void {
    this.log.push(frame);
    if (frame.kind !== 'event' || frame.controller?.kind !== 'viewer.snapshot.requested') return;
    const { snapshotId, numbers } = frame.controller;
    this.requests.push({ snapshotId, numbers });
    // A real pane answers after drawing, never inside the engine's own send.
    void Promise.resolve().then(() => this.respond(snapshotId));
  }

  private async respond(snapshotId: string): Promise<void> {
    switch (this.o.behaviour ?? 'answer') {
      case 'answer':
        await this.answer(snapshotId);
        return;
      case 'never':
        return;
      case 'late':
        setTimeout(() => void this.answer(snapshotId), this.o.lateMs ?? 20_000);
        return;
      case 'twice':
        await this.answer(snapshotId);
        await this.answer(snapshotId);
        return;
      case 'disconnect':
        this.conn.detach();
        return;
      case 'error':
        await this.answer(snapshotId, { png: undefined, error: this.o.error ?? 'too large' });
        return;
    }
  }
}
