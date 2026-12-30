import { EventEmitter } from 'node:events';
import { copyFileSync, mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type WebSocket from 'ws';
import { type Config, DEFAULTS } from '../src/config';
import { type FramePort, serveChannel } from '../src/engine/channel';
import { SessionHub } from '../src/engine/hub';
import { type Frame, MAX_FRAME_BYTES, PROTOCOL } from '../src/engine/protocol';
import { decodePart } from '../src/model3d/wire';
import * as store from '../src/store/db';
import { MAX_INVALID_FRAMES, serveSocket } from '../src/web/wschannel';

let hub: SessionHub;
let root = '';

beforeEach(() => {
  store.closeDb();
  process.env.QUAIL_DATA_DIR = mkdtempSync(join(tmpdir(), 'quail-channel-'));
  root = realpathSync(mkdtempSync(join(tmpdir(), 'quail-channel-root-')));
  hub = new SessionHub({ config: structuredClone(DEFAULTS) as Config, roots: [root] });
});
afterEach(async () => {
  await hub.closeAll();
});

/**
 * An in-memory FramePort: what the engine posted, a way to feed it text, and how it was closed. With `binary` it can
 * take binary messages too, which land in `posted` as `{ binary: bytes }` in the order they were sent.
 */
function memoryPort(binary?: { maxBytes: number }) {
  const posted: Record<string, unknown>[] = [];
  let onMessage: (text: string, isBinary?: boolean) => void = () => {};
  let onClose: () => void = () => {};
  const state = { closed: false, reason: undefined as string | undefined };
  const port: FramePort = {
    post: (text) => posted.push(JSON.parse(text)),
    onMessage: (fn) => {
      onMessage = fn;
    },
    onClose: (fn) => {
      onClose = fn;
    },
    close: (reason) => {
      state.closed = true;
      state.reason = reason;
    },
    ...(binary
      ? { postBinary: (bytes: Uint8Array) => posted.push({ binary: bytes }), maxBinaryBytes: binary.maxBytes }
      : {}),
  };
  const send = (frame: unknown) => onMessage(typeof frame === 'string' ? frame : JSON.stringify(frame));
  const sendBinary = () => onMessage('', true);
  const replyTo = async (requestId: string) => {
    for (let i = 0; i < 200; i++) {
      const found = posted.find((f) => f.kind === 'reply' && f.requestId === requestId);
      if (found) return found as { ok: boolean; error?: { code: string } };
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error(`no reply to ${requestId}`);
  };
  return { port, posted, send, sendBinary, replyTo, state, hangUp: () => onClose() };
}

const hello = {
  kind: 'hello',
  protocol: { major: PROTOCOL.major, minor: PROTOCOL.minor },
  client: { name: 't', version: '0' },
  requires: [],
};
const setAutoApprove = {
  kind: 'request',
  requestId: 'r1',
  method: 'config.set',
  params: { key: 'autoApprove', value: true },
};

describe('serveChannel', () => {
  it('answers hello with ready, and refuses a request sent before hello', async () => {
    const m = memoryPort();
    serveChannel(m.port, hub, { operator: false });
    m.send({ kind: 'request', requestId: 'early', method: 'config.fields', params: {} });
    expect((await m.replyTo('early')).error?.code).toBe('invalid');
    m.send(hello);
    expect(m.posted.some((f) => f.kind === 'ready')).toBe(true);
  });

  it('tells a browser that has signed out since it connected nothing, not even at hello', () => {
    const m = memoryPort();
    serveChannel(m.port, hub, { operator: false, signedIn: () => false });
    m.send(hello);
    expect(m.posted).toEqual([]);
  });

  it('says nothing of which conversations run or are saved until the client has said hello', () => {
    const m = memoryPort();
    let tell: (f: Frame) => void = () => {};
    const attach: SessionHub['attach'] = (out) => {
      tell = out.send;
      return { handle: async () => {}, detach: () => {} };
    };
    serveChannel(m.port, { attach }, { operator: false });
    const live = { kind: 'live' as const, sessionId: 's1', running: true, waiting: false };
    const saved = { kind: 'saved' as const, deleted: ['s1'] };
    const pictures = { kind: 'pictures' as const, jobs: [] };
    tell(live);
    tell(saved);
    tell(pictures);
    expect(m.posted).toEqual([]);
    m.send(hello);
    tell(live);
    expect(m.posted.at(-1)).toEqual(live);
    tell(saved);
    expect(m.posted.at(-1)).toEqual(saved);
    tell(pictures);
    expect(m.posted.at(-1)).toEqual(pictures);
  });

  it('offers no voice, assistant or pictures for a hub that says nothing of them', () => {
    const m = memoryPort();
    // The terminal's viewer server, which attaches clients and has no capabilities() of its own.
    serveChannel(m.port, { attach: () => ({ handle: async () => {}, detach: () => {} }) }, { operator: false });
    m.send(hello);
    const ready = m.posted.find((f) => f.kind === 'ready') as { capabilities: string[] };
    expect(ready.capabilities).toContain('viewer3d');
    for (const absent of ['voice', 'assistant', 'pictures']) expect(ready.capabilities).not.toContain(absent);
  });

  it('does not offer voice in its ready frame when the hub has no speech', () => {
    const m = memoryPort();
    serveChannel(m.port, hub, { operator: false });
    m.send(hello);
    const ready = m.posted.find((f) => f.kind === 'ready') as { capabilities: string[] };
    expect(ready.capabilities).toContain('hub');
    expect(ready.capabilities).not.toContain('voice');
  });

  it('an oversized frame gets a tooLarge reply, and five invalid frames close the port', async () => {
    const m = memoryPort();
    serveChannel(m.port, hub, { operator: false });
    m.send(hello);
    const big = JSON.stringify({
      kind: 'request',
      requestId: 'big',
      method: 'x',
      params: { s: 'a'.repeat(MAX_FRAME_BYTES) },
    });
    m.send(big);
    expect((await m.replyTo('big')).error?.code).toBe('tooLarge');
    expect(m.state.closed).toBe(false);
    for (let i = 1; i < MAX_INVALID_FRAMES; i++) m.send('not json');
    expect(m.state.closed).toBe(true);
  });

  it('an operator port may set autoApprove; a port served without operator may not', async () => {
    const op = memoryPort();
    serveChannel(op.port, hub, { operator: true });
    op.send(hello);
    op.send(setAutoApprove);
    expect((await op.replyTo('r1')).ok).toBe(true);

    const plain = memoryPort();
    serveChannel(plain.port, hub, { operator: false });
    plain.send(hello);
    plain.send(setAutoApprove);
    expect((await plain.replyTo('r1')).error?.code).toBe('untrusted');
  });

  it('closing the port detaches its client, and its conversation keeps running', async () => {
    const m = memoryPort();
    serveChannel(m.port, hub, { operator: false });
    m.send(hello);
    m.send({ kind: 'request', requestId: 'o', method: 'session.open', params: { cwd: root, mode: 'chat' } });
    expect((await m.replyTo('o')).ok).toBe(true);
    expect(hub.live()).toEqual([expect.objectContaining({ clients: 1 })]);
    m.hangUp();
    expect(hub.live()).toEqual([expect.objectContaining({ clients: 0 })]);
  });

  it('takes a word that a reply was seen only after hello, and from a client that is signed in', async () => {
    const seen = { kind: 'request', requestId: 's', method: 'sessions.seen', params: { sessionId: 'talk0001' } };
    store.saveSession({ id: 'talk0001', mode: 'chat', model: 'm', title: null, cwd: root }, [
      { role: 'user', content: 'hi' },
    ]);
    const { uid } = store.getDb().prepare('SELECT uid FROM sessions').get() as { uid: string };
    store.markUnseen(uid);
    const unseen = () => store.unseenSessions().map((s) => s.id);

    const early = memoryPort();
    serveChannel(early.port, hub, { operator: false });
    early.send(seen);
    expect((await early.replyTo('s')).error?.code).toBe('invalid');
    expect(unseen()).toEqual(['talk0001']);

    let signedIn = true;
    const left = memoryPort();
    serveChannel(left.port, hub, { operator: false, signedIn: () => signedIn });
    left.send(hello);
    signedIn = false;
    left.send(seen);
    expect(left.state.closed).toBe(true);
    expect(unseen()).toEqual(['talk0001']);

    const page = memoryPort();
    serveChannel(page.port, hub, { operator: false, signedIn: () => true });
    page.send(hello);
    page.send({ ...seen, requestId: 'bad', params: { sessionId: '' } });
    expect((await page.replyTo('bad')).error?.code).toBe('invalid');
    expect(unseen()).toEqual(['talk0001']);
    page.send(seen);
    expect((await page.replyTo('s')).ok).toBe(true);
    expect(unseen()).toEqual([]);
  });

  it('closes the port once signedIn says no', async () => {
    const m = memoryPort();
    serveChannel(m.port, hub, { operator: false, signedIn: () => false });
    m.send(hello);
    m.send({ kind: 'request', requestId: 'r', method: 'config.fields', params: {} });
    expect(m.state.closed).toBe(true);
  });

  it('still refuses binary from a client and counts it, even on a port that can send binary', () => {
    const m = memoryPort({ maxBytes: 1 << 20 });
    serveChannel(m.port, hub, { operator: false });
    m.send(hello);
    for (let i = 1; i < MAX_INVALID_FRAMES; i++) m.sendBinary();
    expect(m.state.closed).toBe(false);
    expect(m.posted.filter((f) => f.kind === 'log').length).toBe(MAX_INVALID_FRAMES - 1);
    m.sendBinary();
    expect(m.state.closed).toBe(true);
    expect(m.state.reason).toBe('Too many invalid frames.');
  });

  it('posts binary to a port that has postBinary: the reply first, then the part', async () => {
    copyFileSync(join(__dirname, 'fixtures', 'model3d', 'cube.stl'), join(root, 'cube.stl'));
    const m = memoryPort({ maxBytes: 1 << 20 });
    serveChannel(m.port, hub, { operator: false });
    m.send(hello);
    m.send({ kind: 'request', requestId: 'o', method: 'session.open', params: { cwd: root, mode: 'chat' } });
    const opened = (await m.replyTo('o')) as { result?: { sessionId: string } };
    const sessionId = opened.result!.sessionId;
    m.send({
      kind: 'request',
      requestId: 'v',
      method: 'command.invoke',
      params: { sessionId, line: '/view3d cube.stl' },
    });
    expect((await m.replyTo('v')).ok).toBe(true);
    m.send({ kind: 'request', requestId: 'mesh', method: 'viewer.mesh', params: { sessionId } });
    const reply = (await m.replyTo('mesh')) as { ok: boolean; result?: { meshId: string; bytes: number } };
    expect(reply.ok).toBe(true);
    const at = m.posted.indexOf(reply as Record<string, unknown>);
    const binary = m.posted[at + 1]?.binary as Uint8Array;
    expect(binary.byteLength).toBe(reply.result!.bytes);
    expect(decodePart(binary).meshId).toBe(reply.result!.meshId);
    expect(m.posted.filter((f) => 'binary' in f)).toHaveLength(1);
  });

  it('a port that cannot send binary is told so in words, and nothing binary is posted', async () => {
    copyFileSync(join(__dirname, 'fixtures', 'model3d', 'cube.stl'), join(root, 'cube.stl'));
    const m = memoryPort();
    serveChannel(m.port, hub, { operator: false });
    m.send(hello);
    m.send({ kind: 'request', requestId: 'o', method: 'session.open', params: { cwd: root, mode: 'chat' } });
    const sessionId = ((await m.replyTo('o')) as { result?: { sessionId: string } }).result!.sessionId;
    m.send({
      kind: 'request',
      requestId: 'v',
      method: 'command.invoke',
      params: { sessionId, line: '/view3d cube.stl' },
    });
    await m.replyTo('v');
    m.send({ kind: 'request', requestId: 'mesh', method: 'viewer.mesh', params: { sessionId } });
    const reply = (await m.replyTo('mesh')) as { ok: boolean; error?: { code: string; message: string } };
    expect(reply.error?.code).toBe('unavailable');
    expect(reply.error?.message).toMatch(/can't take the part/);
  });

  it('a part bigger than the port carries in one message is refused in words that name the limit', async () => {
    copyFileSync(join(__dirname, 'fixtures', 'model3d', 'cube.stl'), join(root, 'cube.stl'));
    const m = memoryPort({ maxBytes: 100 });
    serveChannel(m.port, hub, { operator: false });
    m.send(hello);
    m.send({ kind: 'request', requestId: 'o', method: 'session.open', params: { cwd: root, mode: 'chat' } });
    const sessionId = ((await m.replyTo('o')) as { result?: { sessionId: string } }).result!.sessionId;
    m.send({
      kind: 'request',
      requestId: 'v',
      method: 'command.invoke',
      params: { sessionId, line: '/view3d cube.stl' },
    });
    await m.replyTo('v');
    m.send({ kind: 'request', requestId: 'mesh', method: 'viewer.mesh', params: { sessionId } });
    const reply = (await m.replyTo('mesh')) as { ok: boolean; error?: { code: string; message: string } };
    expect(reply.error?.code).toBe('tooLarge');
    expect(reply.error?.message).toMatch(/at most 100 bytes/);
    expect(m.posted.some((f) => 'binary' in f)).toBe(false);
  });

  it('a WebSocket carries the part as one binary message, and still refuses binary from the browser', async () => {
    copyFileSync(join(__dirname, 'fixtures', 'model3d', 'cube.stl'), join(root, 'cube.stl'));
    const ws = fakeSocket();
    serveSocket(ws as unknown as WebSocket, hub);
    const request = (requestId: string, method: string, params: Record<string, unknown>) =>
      ws.emit('message', Buffer.from(JSON.stringify({ kind: 'request', requestId, method, params })), false);
    ws.emit('message', Buffer.from(JSON.stringify(hello)), false);
    request('o', 'session.open', { cwd: root, mode: 'chat' });
    const sessionId = (await ws.reply('o')).result.sessionId as string;
    request('v', 'command.invoke', { sessionId, line: '/view3d cube.stl' });
    await ws.reply('v');
    request('mesh', 'viewer.mesh', { sessionId });
    const reply = await ws.reply('mesh');
    const at = ws.sent.findIndex((m) => m.data === JSON.stringify(reply));
    expect(ws.sent[at + 1].binary).toBe(true);
    expect(decodePart(ws.sent[at + 1].data as Uint8Array).meshId).toBe(reply.result.meshId);
    for (let i = 0; i < MAX_INVALID_FRAMES; i++) ws.emit('message', Buffer.from([1, 2, 3]), true);
    expect(ws.closedWith).toBe(1008);
  });
});

/** Enough of a ws WebSocket for serveSocket: what it sent (and whether as binary), and the code it closed with. */
function fakeSocket() {
  const sent: { data: unknown; binary: boolean }[] = [];
  const ws = Object.assign(new EventEmitter(), {
    OPEN: 1,
    readyState: 1,
    sent,
    closedWith: undefined as number | undefined,
    send(data: unknown, o?: { binary?: boolean }) {
      sent.push({ data, binary: o?.binary === true });
    },
    close(code: number) {
      ws.closedWith = code;
    },
    async reply(requestId: string): Promise<{ ok: boolean; result: Record<string, unknown> }> {
      for (let i = 0; i < 200; i++) {
        for (const m of sent) {
          if (m.binary) continue;
          const f = JSON.parse(m.data as string);
          if (f.kind === 'reply' && f.requestId === requestId) return f;
        }
        await new Promise((r) => setTimeout(r, 10));
      }
      throw new Error(`no reply to ${requestId}`);
    },
  });
  return ws;
}
