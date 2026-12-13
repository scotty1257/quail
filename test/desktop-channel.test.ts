import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type Config, DEFAULTS } from '../src/config';
import { type FramePort, serveChannel } from '../src/desktop/channel';
import { SessionHub } from '../src/desktop/hub';
import { MAX_FRAME_BYTES, PROTOCOL } from '../src/desktop/protocol';
import { MAX_INVALID_FRAMES } from '../src/web/wschannel';

let hub: SessionHub;
let root = '';

beforeEach(() => {
  process.env.QUAIL_DATA_DIR = mkdtempSync(join(tmpdir(), 'quail-channel-'));
  root = realpathSync(mkdtempSync(join(tmpdir(), 'quail-channel-root-')));
  hub = new SessionHub({ config: structuredClone(DEFAULTS) as Config, roots: [root] });
});
afterEach(async () => {
  await hub.closeAll();
});

/** An in-memory FramePort: what the engine posted, a way to feed it text, and how it was closed. */
function memoryPort() {
  const posted: Record<string, unknown>[] = [];
  let onMessage: (text: string) => void = () => {};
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
  };
  const send = (frame: unknown) => onMessage(typeof frame === 'string' ? frame : JSON.stringify(frame));
  const replyTo = async (requestId: string) => {
    for (let i = 0; i < 200; i++) {
      const found = posted.find((f) => f.kind === 'reply' && f.requestId === requestId);
      if (found) return found as { ok: boolean; error?: { code: string } };
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error(`no reply to ${requestId}`);
  };
  return { port, posted, send, replyTo, state, hangUp: () => onClose() };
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

  it('closes the port once signedIn says no', async () => {
    const m = memoryPort();
    serveChannel(m.port, hub, { operator: false, signedIn: () => false });
    m.send(hello);
    m.send({ kind: 'request', requestId: 'r', method: 'config.fields', params: {} });
    expect(m.state.closed).toBe(true);
  });
});
